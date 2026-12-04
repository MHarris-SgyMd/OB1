#!/usr/bin/env bun
/**
 * test-slot-relay.ts — the coordinator's slot relay (SMD-3379 PR 3b-1), end to end and with no database: the host's
 * broker (deploy/federated/broker.ts) started in this process on a free port, the relay (db/slot-relay.ts) as the
 * coordinator opens it, and passes as child processes started with an IPC channel, as supervise.ts starts them, each
 * installing server-portable/slots.ts's hook and making model calls through the seam. The children's database is one
 * nothing answers, so a call that takes its own share runs at once (the semaphore failing open); a test tells `own`
 * from a broker grant by the relay's count (`state().own`).
 *
 *   bun test-slot-relay.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hashKey, parseRegistry, startBroker, type Broker, type Registry } from "../deploy/federated/broker.ts";
import { RELAY_PATH, serveRelay, startRelay, type Relay, type RelayPort } from "./slot-relay.ts";
import { RELAY_URL, type RelayTimes } from "../server-portable/slots.ts";

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string, detail?: unknown): void => {
  if (cond) pass++;
  else { fail++; console.error(`  ✗ ${msg}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`); }
};
const section = (name: string) => console.log(`\n${name}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = performance.now() + ms;
  while (!cond()) { if (performance.now() > end) return false; await sleep(5); }
  return true;
}

const BASE = "http://host.containers.internal:11434/v1";
const KEYS = { stable: "slot_relay-stable", canary: "slot_relay-canary" };
const SP = resolve(import.meta.dir, "../server-portable");

function registry(over: { slots?: number; reserve?: number; warm?: number } = {}): Registry {
  const { registry: r, problems } = parseRegistry(`broker:\n  warm_s: ${over.warm ?? 0}\nservers:\n  ollama:\n    bases: [${BASE}]\n    slots: ${over.slots ?? 1}\n    reserve: ${over.reserve ?? 0}\nbrains:\n${Object.entries(KEYS).map(([n, k]) => `  ${n}:\n    key: "${hashKey(k)}"\n`).join("")}`);
  if (!r) throw new Error(problems.join("; "));
  return r;
}
const pool = (b: Broker) => b.snapshot()["ollama/m"] ?? { live: 0, background: 0, waiting: {}, used: {} };

// A pass, as far as its model calls go: the hook installed as a pass's entry installs it, then calls on command.
const DIR = mkdtempSync(join(tmpdir(), "ob1-slot-relay-"));
const CHILD = join(DIR, "pass.ts");
writeFileSync(CHILD, `
import { installBackgroundSlots } from ${JSON.stringify(join(SP, "slots.ts"))};
import { asPass, modelCall, withCallWaits } from ${JSON.stringify(join(SP, "model-call.ts"))};
const send = (m) => process.send?.(m);
// The api socket's clocks a row asks for (SMD-4715): TEST_RELAY_TIMES, JSON, the production ones where it names none.
installBackgroundSlots({ url: "postgres://nobody@127.0.0.1:1/none", raw: process.argv[3] ?? "chat=1", connectS: 1, log: (l) => send({ ev: "log", line: l }), relaySocket: true, relayTimes: process.env.TEST_RELAY_TIMES ? JSON.parse(process.env.TEST_RELAY_TIMES) : undefined });
const ends = new Map();
async function call(m) {
  const stop = m.abortAfter ? AbortSignal.timeout(m.abortAfter) : undefined;
  const at = performance.now();
  try {
    await withCallWaits({ waiting: () => send({ ev: "waiting", id: m.id }), running: () => {} }, () => asPass("extract", () =>
      modelCall({ type: "chat", model: "m", base: m.base ?? ${JSON.stringify(BASE)}, purpose: "test", cls: m.cls ?? "background", ...(stop ? { signal: stop } : {}) }, async () => {
        send({ ev: "run", id: m.id, ms: Math.round(performance.now() - at) });
        await new Promise((r) => ends.set(m.id, r));
      })));
    send({ ev: "ended", id: m.id });
  } catch (e) { send({ ev: "stopped", id: m.id }); }
}
process.on("message", (m) => {
  if (m?.cmd === "call") void call(m);
  else if (m?.cmd === "burst") {
    // n calls at once, each ending as it runs: how many ran, and the most at once.
    let ran = 0, now = 0, most = 0;
    void Promise.all(Array.from({ length: m.n }, (_, i) => modelCall({ type: "chat", model: "m", base: ${JSON.stringify(BASE)}, purpose: "test", cls: "background" }, async () => {
      now++; most = Math.max(most, now); ran++;
      await new Promise((r) => setTimeout(r, 1));
      now--;
    }))).then(() => send({ ev: "burst", ran, most }));
  }
  else if (m?.cmd === "end") ends.get(m.id)?.();
});
send({ ev: "ready" });
// A follower stays up on its own handles (its database, its timers), not on the relay's channel: so does this one,
// but for "once", which does one call and has nothing else.
if (process.argv[2] === "once") { void call({ id: "once" }); setTimeout(() => ends.get("once")?.(), 50); }
else if (process.argv[2] !== "none") setInterval(() => {}, 1000);
`);

type Ev = { ev: string; id?: string; line?: string; ms?: number };
type Pass = { evs: Ev[]; proc: ReturnType<typeof Bun.spawn>; cmd(m: object): void; saw(ev: string, id?: string): boolean; wait(ev: string, id?: string, ms?: number): Promise<boolean> };

/** A pass started as supervise.ts starts one under a relay: a channel, OB1_SLOT_RELAY=ipc, the relay's frames to its port. */
async function startPass(port: RelayPort | null, opts: { relayEnv?: boolean; mode?: string; raw?: string; env?: Record<string, string> } = {}): Promise<Pass> {
  const evs: Ev[] = [];
  const proc = Bun.spawn([process.execPath, "--no-env-file", CHILD, opts.mode ?? "keep", ...(opts.raw ? [opts.raw] : [])], {
    env: { PATH: process.env.PATH ?? "", HOME: DIR, ...(opts.relayEnv === false ? {} : { OB1_SLOT_RELAY: "ipc" }), ...opts.env },
    stdio: ["ignore", "inherit", "inherit"],
    ipc: (m: Ev & { slot?: string }) => { if (m && typeof m === "object" && "slot" in m) port?.onMessage(m); else evs.push(m); },
    serialization: "json",
  });
  port?.attach((m) => { if (proc.exitCode === null && proc.signalCode === null) proc.send(m); });
  void proc.exited.then(() => port?.detach());
  const saw = (ev: string, id?: string) => evs.some((e) => e.ev === ev && (id === undefined || e.id === id));
  const p: Pass = { evs, proc, cmd: (m) => proc.send(m), saw, wait: (ev, id, ms = 3000) => until(() => saw(ev, id), ms) };
  await p.wait("ready", undefined, 5000);
  return p;
}
const kill = async (p: Pass) => { if (p.proc.exitCode === null && p.proc.signalCode === null) { p.proc.kill("SIGKILL"); await p.proc.exited; } };

async function withBroker(reg: Registry, fn: (b: Broker, logs: string[]) => Promise<void>, port = 0): Promise<void> {
  const logs: string[] = [];
  const b = startBroker(reg, { port, log: (l) => logs.push(l) });
  try { await fn(b, logs); } finally { await b.stop(); }
}
const relayTo = (b: Broker, key: string, logs: string[] = []) => startRelay({ url: `ws://127.0.0.1:${b.port}/v1/slots`, key, log: (l) => logs.push(l), reconnectMs: { first: 50, max: 200 } });
const upOf = (r: Relay) => until(() => r.state().broker === "up", 3000);

section("[1] a pass's background calls take the broker's slots through the relay");
await withBroker(registry({ slots: 1 }), async (b) => {
  const relay = relayTo(b, KEYS.stable);
  ok(await upOf(relay), "the relay reaches the broker");
  const a = await startPass(relay.port("sleep"));
  a.cmd({ cmd: "call", id: "c1" });
  ok(await a.wait("run", "c1"), "a background call runs");
  ok(await until(() => pool(b).background === 1), "on a broker grant, counted there", b.snapshot());
  a.cmd({ cmd: "call", id: "c2" });
  ok(await a.wait("waiting", "c2"), "a second, the slot taken, is told it waits");
  ok(!a.saw("run", "c2") && pool(b).waiting.stable === 1, "and waits at the broker, not on its own share", b.snapshot());
  a.cmd({ cmd: "end", id: "c1" });
  ok(await a.wait("run", "c2"), "the first ended, the second runs");
  a.cmd({ cmd: "end", id: "c2" });
  ok(await a.wait("ended", "c2") && await until(() => pool(b).background === 0), "and its done gives the slot back", b.snapshot());
  ok(relay.state().asks === 0 && relay.state().grants === 0, "the relay holds nothing after", relay.state());
  await kill(a); await relay.stop();
});

section("[2] two passes share the brain's slots; two brains split them");
await withBroker(registry({ slots: 1 }), async (b) => {
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const [x, y] = [await startPass(relay.port("extract")), await startPass(relay.port("consolidate"))];
  x.cmd({ cmd: "call", id: "x1" });
  await x.wait("run", "x1");
  y.cmd({ cmd: "call", id: "y1" });
  ok(await y.wait("waiting", "y1") && !y.saw("run", "y1"), "the brain's second pass waits for the slot its first holds: the brain's calls are one at the broker");
  x.cmd({ cmd: "end", id: "x1" });
  ok(await y.wait("run", "y1"), "and takes it as it is given back");
  y.cmd({ cmd: "end", id: "y1" });
  await y.wait("ended", "y1");
  await kill(x); await kill(y); await relay.stop();
});

await withBroker(registry({ slots: 1 }), async (b) => {
  const [rs, rc] = [relayTo(b, KEYS.stable), relayTo(b, KEYS.canary)];
  await upOf(rs); await upOf(rc);
  const [s, c] = [await startPass(rs.port("sleep")), await startPass(rc.port("sleep"))];
  s.cmd({ cmd: "call", id: "s1" }); await s.wait("run", "s1");
  s.cmd({ cmd: "call", id: "s2" }); c.cmd({ cmd: "call", id: "c1" });
  await s.wait("waiting", "s2"); await c.wait("waiting", "c1");
  await sleep(30);
  s.cmd({ cmd: "end", id: "s1" });
  ok(await c.wait("run", "c1") && !s.saw("run", "s2"), "two brains, each through its own coordinator: the slot goes to the brain that has had less of it");
  c.cmd({ cmd: "end", id: "c1" });
  ok(await s.wait("run", "s2"), "then back");
  s.cmd({ cmd: "end", id: "s2" });
  await kill(s); await kill(c); await rs.stop(); await rc.stop();
});

section("[3] a pass killed mid-call gives back what it held");
await withBroker(registry({ slots: 1 }), async (b) => {
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const a = await startPass(relay.port("sleep"));
  a.cmd({ cmd: "call", id: "k1" }); await a.wait("run", "k1");
  a.cmd({ cmd: "call", id: "k2" }); await a.wait("waiting", "k2");
  await kill(a);
  ok(await until(() => !("ollama/m" in b.snapshot())), "its grant and its waiting ask are gone from the broker once it ends", b.snapshot());
  ok(relay.state().asks === 0 && relay.state().grants === 0, "and from the relay", relay.state());
  await relay.stop();
});

section("[4] the broker away: a grace, then own shares, and every call running counted on its return");
{
  const reg = registry({ slots: 1 });
  const logs: string[] = [];
  let b = startBroker(reg, { port: 0, log: () => {} });
  const port = b.port;
  const relay = relayTo(b, KEYS.stable, logs);
  await upOf(relay);
  const a = await startPass(relay.port("sleep"));
  a.cmd({ cmd: "call", id: "r1" }); await a.wait("run", "r1");
  a.cmd({ cmd: "call", id: "r2" }); await a.wait("waiting", "r2");
  await b.stop();
  const lostAt = performance.now();
  ok(await until(() => relay.state().broker === "down"), "the relay sees the broker gone", relay.state());
  ok(!(await a.wait("run", "r2", 2000)), "the waiting call waits out the grace for it, not on its own share at once");
  ok(await a.wait("run", "r2", 4000), "then runs on the pass's own share");
  const waitedMs = performance.now() - lostAt;
  ok(waitedMs >= 2500, `after GRACE_MS (${Math.round(waitedMs)} ms)`, waitedMs);
  a.cmd({ cmd: "call", id: "r3" });
  ok(await a.wait("run", "r3"), "a call asked past the grace runs on its own share at once");
  ok(logs.filter((l) => /asks wait 3 s for it/.test(l)).length === 1, "the loss said once for the spell", logs);
  b = startBroker(reg, { port, log: () => {} });
  try {
    ok(await upOf(relay), "the broker back, the relay reconnects");
    ok(await until(() => pool(b).background === 3), "and every call still running is counted there — the grant and the two on the pass's own share", b.snapshot());
    ok(logs.some((l) => /restarted.*3 calls still running re-registered/.test(l)), "saying the broker restarted", logs);
    a.cmd({ cmd: "end", id: "r1" }); a.cmd({ cmd: "end", id: "r2" }); a.cmd({ cmd: "end", id: "r3" });
    ok(await until(() => pool(b).background === 0), "their dones land at the new broker", b.snapshot());
  } finally { await kill(a); await relay.stop(); await b.stop(); }
}

{
  // A link lost and back within the grace: the waiting ask is asked again, its time carried — never its own share.
  const reg = registry({ slots: 1 });
  let b = startBroker(reg, { port: 0, log: () => {} });
  const port = b.port;
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const a = await startPass(relay.port("sleep"));
  a.cmd({ cmd: "call", id: "q1" }); await a.wait("run", "q1");
  a.cmd({ cmd: "call", id: "q2" }); await a.wait("waiting", "q2");
  await b.stop();
  await until(() => relay.state().broker === "down");
  b = startBroker(reg, { port, log: () => {} });
  try {
    ok(await upOf(relay), "the broker back within the grace");
    ok(await until(() => pool(b).background === 1 && pool(b).waiting.stable === 1), "the running call re-registered and the waiting ask asked again", b.snapshot());
    ok(!a.saw("run", "q2"), "the waiting call never ran on its own share");
    a.cmd({ cmd: "end", id: "q1" });
    ok(await a.wait("run", "q2"), "it runs on the broker's grant once the slot is given back");
    a.cmd({ cmd: "end", id: "q2" });
    ok(await until(() => pool(b).background === 0), "and its done lands", b.snapshot());
  } finally { await kill(a); await relay.stop(); await b.stop(); }
}

{
  // An ask parked over a lost link carries its time waited to the next socket: aged there (max_wait_s 1, parked 1.2 s), it
  // goes before an ask of the same brain put first after the reconnect — asked afresh it would not have aged.
  const reg = registry({ slots: 1 });
  let b = startBroker(reg, { port: 0, log: () => {} });
  const port0 = b.port;
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const got: { slot: string; id: string }[] = [];
  const port = relay.port("probe");
  port.attach((m) => got.push(m));
  port.onMessage({ slot: "ask", id: "hold", base: BASE, model: "m", cls: "background" });
  await until(() => got.some((m) => m.slot === "go" && m.id === "hold"));
  await b.stop();
  await until(() => relay.state().broker === "down");
  port.onMessage({ slot: "ask", id: "aged", base: BASE, model: "m", cls: "background", max_wait_s: 1 });
  await sleep(1200);
  b = startBroker(reg, { port: port0, log: () => {} });
  try {
    await upOf(relay);
    await until(() => pool(b).background === 1 && pool(b).waiting.stable === 1);
    port.onMessage({ slot: "ask", id: "first", base: BASE, model: "m", cls: "background", first: true });
    await until(() => pool(b).waiting.stable === 2);
    port.onMessage({ slot: "done", id: "hold" });
    ok(await until(() => got.some((m) => m.slot === "go" && (m.id === "aged" || m.id === "first"))) && got.some((m) => m.slot === "go" && m.id === "aged") && !got.some((m) => m.slot === "go" && m.id === "first"),
      "an ask parked over a lost link keeps its age at the next broker (waited_s): aged, it goes before a later ask put first", got);
    port.detach();
  } finally { await relay.stop(); await b.stop(); }
}

section("[5] past the broker's limit: asks wait in the relay, never on their own share");
await withBroker(registry({ slots: 1 }), async (b) => {
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const a = await startPass(relay.port("sleep"));
  let most = 0;
  const watch = setInterval(() => { most = Math.max(most, pool(b).background); }, 2);
  a.cmd({ cmd: "burst", n: 1100 });
  ok(await a.wait("burst", undefined, 60_000), "1100 calls at once all run");
  clearInterval(watch);
  const burst = a.evs.find((e) => e.ev === "burst") as unknown as { ran: number; most: number };
  ok(burst.ran === 1100 && burst.most === 1 && most <= 1, `one at a time on the one slot, none on its own share beside it (ran ${burst.ran}, most at once ${burst.most}, the broker's most ${most})`);
  ok(relay.state().parked === 0 && relay.state().asks === 0, "the relay holds nothing after", relay.state());
  await kill(a); await relay.stop();
});

section("[6] a broker frozen, a bad frame, a refused key, `off`");
{
  // The broker as a process of its own, frozen (SIGSTOP) with its socket open: the relay drops it once it has said
  // nothing for idle_s, and the waiting call runs on its own share after the grace.
  const brokerFile = resolve(import.meta.dir, "../deploy/federated/broker.ts");
  const regFile = join(DIR, "frozen.yaml");
  writeFileSync(regFile, `broker:\n  idle_s: 8\n  warm_s: 0\nservers:\n  ollama:\n    bases: [${BASE}]\n    slots: 1\n    reserve: 0\nbrains:\n  stable:\n    key: "${hashKey(KEYS.stable)}"\n`);
  // A port of the broker's own choosing (--port 0), read from its start line: no collision with another suite's.
  const bp = Bun.spawn([process.execPath, "--no-env-file", brokerFile, "--registry", regFile, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  let started = "";
  const reader = (bp.stdout as ReadableStream<Uint8Array>).getReader();
  void (async () => { for (;;) { const r = await reader.read(); if (r.done) return; started += new TextDecoder().decode(r.value); } })();
  await until(() => /serving on port \d+/.test(started), 8000);
  const port = Number(/serving on port (\d+)/.exec(started)?.[1] ?? 0);
  const logs: string[] = [];
  const relay = startRelay({ url: `ws://127.0.0.1:${port}/v1/slots`, key: KEYS.stable, log: (l) => logs.push(l), reconnectMs: { first: 50, max: 200 } });
  try {
    ok(await until(() => relay.state().broker === "up", 8000), "the relay reaches a broker of its own process");
    const a = await startPass(relay.port("sleep"));
    a.cmd({ cmd: "call", id: "f1" }); await a.wait("run", "f1");
    a.cmd({ cmd: "call", id: "f2" }); await a.wait("waiting", "f2");
    bp.kill("SIGSTOP");
    const t0 = performance.now();
    a.cmd({ cmd: "call", id: "f3" });
    ok(!(await a.wait("run", "f3", 2000)), "an ask made after the freeze is told it waits by the relay, not sent to its own share at 1 s");
    ok(await a.wait("run", "f2", 25_000), "the broker frozen, the waiting call runs on its own share");
    const took = performance.now() - t0;
    ok(took > 6000 && took < 20_000, `after the relay heard nothing for idle_s and the grace (${Math.round(took)} ms)`, took);
    ok(logs.some((l) => /silent for 8 s/.test(l)), "saying the broker went silent", logs);
    ok(await a.wait("run", "f3", 5000), "and so does the one asked after the freeze");
    a.cmd({ cmd: "end", id: "f1" }); a.cmd({ cmd: "end", id: "f2" }); a.cmd({ cmd: "end", id: "f3" });
    await kill(a);
  } finally {
    bp.kill("SIGCONT"); bp.kill("SIGKILL"); await bp.exited;
    await relay.stop();
  }
}

await withBroker(registry({ slots: 1 }), async (b) => {
  const logs: string[] = [];
  const relay = relayTo(b, KEYS.stable, logs);
  await upOf(relay);
  const boot = relay.state().boot;
  const a = await startPass(relay.port("sleep"));
  a.cmd({ cmd: "call", id: "g1" }); await a.wait("run", "g1");
  const owns: unknown[] = [];
  const port = relay.port("probe");
  port.attach((m) => owns.push(m));
  port.onMessage({ slot: "ask", id: "big", base: "h".repeat(5000), model: "m", cls: "background" });
  port.onMessage({ slot: "ask", id: "neg", base: BASE, model: "m", cls: "background", max_wait_s: -1 });
  await sleep(200);
  ok(JSON.stringify(owns) === JSON.stringify([{ slot: "own", id: "big" }, { slot: "own", id: "neg" }]), "a frame the broker would refuse is answered own, never passed on", owns);
  ok(relay.state().broker === "up" && relay.state().boot === boot && !logs.some((l) => /was lost|the broker refused/.test(l)) && pool(b).background === 1, "and the brain's socket stays up, the pass's grant with it, the broker never asked", { s: relay.state(), logs });
  port.onMessage({ slot: "running", id: "own1", base: BASE, model: "m", cls: "background" });
  ok(await until(() => pool(b).background === 2), "a call a pass runs on its own share, the broker up, is counted there at once", b.snapshot());
  port.onMessage({ slot: "done", id: "own1" });
  ok(await until(() => pool(b).background === 1), "and given back at its done", b.snapshot());
  a.cmd({ cmd: "end", id: "g1" });
  await kill(a); await relay.stop();

  const refusedLogs: string[] = [];
  const refused = relayTo(b, "slot_not-a-brain", refusedLogs);
  ok(await until(() => refusedLogs.some((l) => /refused this brain's key \(401\)/.test(l)), 5000), "a key the broker refuses is named, not read as an outage", refusedLogs);
  await refused.stop();

  const relay2 = relayTo(b, KEYS.stable);
  await upOf(relay2);
  const off = await startPass(relay2.port("sleep"), { raw: "off" });
  off.cmd({ cmd: "call", id: "o1" });
  ok(await off.wait("run", "o1") && await until(() => pool(b).background === 1), "OB1_BACKGROUND_SLOTS=off holds nothing to the pass's own shares but leaves the broker in", b.snapshot());
  off.cmd({ cmd: "end", id: "o1" });
  await kill(off); await relay2.stop();
});

section("[7] what the broker does not broker, a live call, a stop while waiting");
await withBroker(registry({ slots: 1 }), async (b) => {
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const a = await startPass(relay.port("sleep"));
  a.cmd({ cmd: "call", id: "u1", base: "https://api.example.invalid/v1" });
  ok(await a.wait("run", "u1") && !("ollama/m" in b.snapshot()), "a base the broker has no server for runs on the pass's own share");
  const u1 = a.evs.find((e) => e.ev === "run" && e.id === "u1")?.ms ?? Infinity;
  ok(u1 < 500, `at once, on the broker's word, not after RELAY_ANSWER_MS (${u1} ms)`, u1);
  a.cmd({ cmd: "end", id: "u1" });
  a.cmd({ cmd: "call", id: "bg" }); await a.wait("run", "bg");
  a.cmd({ cmd: "call", id: "lv", cls: "live" });
  ok(await a.wait("run", "lv"), "a live call runs at once, the slot taken by a background one");
  ok(await until(() => pool(b).live === 1), "and is counted at the broker while it runs", b.snapshot());
  a.cmd({ cmd: "end", id: "lv" });
  ok(await until(() => pool(b).live === 0), "and its done lands", b.snapshot());
  a.cmd({ cmd: "call", id: "ab", abortAfter: 200 });
  await a.wait("waiting", "ab");
  ok(await a.wait("stopped", "ab") && !a.saw("run", "ab"), "a stop while it waits ends the call");
  ok(await until(() => !pool(b).waiting.stable), "and withdraws its ask at the broker", b.snapshot());
  a.cmd({ cmd: "end", id: "bg" });
  await kill(a); await relay.stop();
});

section("[8] no relay, a silent relay, a pass that exits");
await withBroker(registry({ slots: 1 }), async (b) => {
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const port = relay.port("sleep");
  const frames: unknown[] = [];
  const watched: RelayPort = { onMessage: (m) => { frames.push(m); port.onMessage(m); }, attach: port.attach, detach: port.detach };
  const plain = await startPass(watched, { relayEnv: false });
  plain.cmd({ cmd: "call", id: "p1" });
  ok(await plain.wait("run", "p1") && frames.length === 0, "a pass not told OB1_SLOT_RELAY=ipc asks no relay, its channel or not", frames);
  plain.cmd({ cmd: "end", id: "p1" });
  await kill(plain);
  const deaf: RelayPort = { onMessage: () => {}, attach: () => {}, detach: () => {} };
  const s = await startPass(deaf);
  s.cmd({ cmd: "call", id: "d1" });
  const t0 = performance.now();
  ok(await s.wait("run", "d1", 3000), "a relay that never answers: the call runs on its own share");
  const took = performance.now() - t0;
  ok(took >= 900 && took < 2500, `after RELAY_ANSWER_MS (${Math.round(took)} ms)`, took);
  s.cmd({ cmd: "end", id: "d1" });
  s.cmd({ cmd: "call", id: "dl", cls: "live" });
  ok(await s.wait("run", "dl", 3000), "a live call beside that relay runs");
  const dl = s.evs.find((e) => e.ev === "run" && e.id === "dl")?.ms ?? Infinity;
  ok(dl < 300, `at once: a live call never waits on the relay (${dl} ms)`, dl);
  s.cmd({ cmd: "end", id: "dl" });
  await kill(s);
  const once = await startPass(relay.port("board-sync"), { mode: "once" });
  const code = await Promise.race([once.proc.exited, sleep(8000).then(() => "still running")]);
  ok(code === 0, "a pass whose work is done exits on its own, its channel to the relay open", code);
  await kill(once);
  const idle = await startPass(relay.port("extract"), { mode: "none" });
  const idleCode = await Promise.race([idle.proc.exited, sleep(8000).then(() => "still running")]);
  ok(idleCode === 0, "and so does one that never asked: the channel is let go from the start", idleCode);
  await kill(idle);
  await relay.stop();
});

section("[9] live calls counted whatever the broker's state; dials that hang; a broker back in 2 s");
{
  const reg = registry({ slots: 1 });
  let b = startBroker(reg, { port: 0, log: () => {} });
  const port0 = b.port;
  const relay = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 }, graceMs: 300 });
  await upOf(relay);
  const port = relay.port("probe");
  const got: { slot: string; id: string }[] = [];
  port.attach((m) => got.push(m));
  await b.stop();
  await until(() => relay.state().broker === "down");
  await sleep(500);
  port.onMessage({ slot: "ask", id: "lv", base: BASE, model: "m", cls: "live" });
  ok(!got.some((m) => m.id === "lv" && m.slot === "own") && relay.state().own === 1, "a live call past the grace is kept as running, not answered own and forgotten", { got, s: relay.state() });
  b = startBroker(reg, { port: port0, log: () => {} });
  try {
    await upOf(relay);
    ok(await until(() => pool(b).live === 1), "and counted live at the broker once it is back", b.snapshot());
    port.onMessage({ slot: "done", id: "lv" });
    ok(await until(() => pool(b).live === 0), "its done lands", b.snapshot());
    // Behind the cap: the broker's max_waiting asks waiting, then a live call — asked past the cap at once.
    for (let i = 0; i < 1025; i++) port.onMessage({ slot: "ask", id: `bg${i}`, base: BASE, model: "m", cls: "background" });
    await until(() => relay.state().parked >= 1);
    port.onMessage({ slot: "ask", id: "lv2", base: BASE, model: "m", cls: "live" });
    ok(await until(() => pool(b).live === 1), "a live call behind the relay's cap is counted at once, not parked behind background asks", { snap: b.snapshot(), s: relay.state() });
    port.detach();
  } finally { await relay.stop(); await b.stop(); }
}

{
  // A peer that takes the TCP connection and never answers: the dial is dropped at the hello's bound and said.
  const silent = Bun.listen({ port: 0, socket: { data() {} }, hostname: "127.0.0.1" });
  const logs: string[] = [];
  const relay = startRelay({ url: `ws://127.0.0.1:${silent.port}/v1/slots`, key: KEYS.stable, log: (l) => logs.push(l), reconnectMs: { first: 50, max: 200 }, helloMs: 400 });
  ok(await until(() => logs.some((l) => /no hello from the broker within 0.4 s of dialling/.test(l)), 3000), "a dial that never completes is dropped at the hello's bound, and said", logs);
  await relay.stop();
  silent.stop(true);
  const http = Bun.serve({ port: 0, fetch: () => new Response("hi"), hostname: "127.0.0.1" });
  const httpLogs: string[] = [];
  const r2 = startRelay({ url: `ws://127.0.0.1:${http.port}/v1/slots`, key: KEYS.stable, log: (l) => httpLogs.push(l), reconnectMs: { first: 50, max: 200 } });
  ok(await until(() => httpLogs.some((l) => /no WebSocket there \(HTTP 200\)/.test(l)), 3000), "a plain HTTP server is named as no WebSocket, not an outage", httpLogs);
  await r2.stop();
  await http.stop(true);
}

{
  // Gone 2 s, under the grace: the relay finds it again inside the grace (dialling every 250 ms), and its waiting ask
  // never takes its own share. The grace is 4 s here, so a slow runner's stop and timers leave margin.
  const reg = registry({ slots: 1 });
  let b = startBroker(reg, { port: 0, log: () => {} });
  const port0 = b.port;
  const relay = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: KEYS.stable, log: () => {}, graceMs: 4000 });
  await upOf(relay);
  const port = relay.port("probe");
  const got: { slot: string; id: string }[] = [];
  port.attach((m) => got.push(m));
  port.onMessage({ slot: "ask", id: "h", base: BASE, model: "m", cls: "background" });
  await until(() => got.some((m) => m.slot === "go" && m.id === "h"));
  port.onMessage({ slot: "ask", id: "w", base: BASE, model: "m", cls: "background" });
  await until(() => got.some((m) => m.slot === "queued" && m.id === "w"));
  await b.stop();
  await sleep(2000);
  b = startBroker(reg, { port: port0, log: () => {} });
  try {
    await sleep(1500);
    ok(!got.some((m) => m.slot === "own"), "a broker gone 2 s is found again within the grace: no ask takes its own share", got);
    ok(got.some((m) => m.slot === "back"), "and each pass is told the broker is back, so a call waiting on its own share asks again", got);
    ok(pool(b).background === 1 && pool(b).waiting.stable === 1, "the grant re-registered and the ask asked again", b.snapshot());
    port.detach();
  } finally { await relay.stop(); await b.stop(); }
}

section("[10] a link cut under a call, a broker that never answers, the broker's limit on live calls");
{
  // The link cut under a running call (a TCP proxy between relay and broker): the broker keeps the grant, the relay's
  // held on its next socket takes it back, and the other brain's ask is never handed the slot meanwhile.
  await withBroker(registry({ slots: 1 }), async (b) => {
    const pairs: { a: { end(): void }; z: { end(): void } }[] = [];
    let refuse = false;
    // Each client's far side and what it sent before that side was open, by the client's socket.
    const sides = new Map<unknown, { peer?: { write(d: Uint8Array): number; end(): void }; buf: Uint8Array[] }>();
    const proxy = Bun.listen({
      port: 0,
      socket: {
        open(cli) {
          if (refuse) { cli.end(); return; }
          const side: { peer?: { write(d: Uint8Array): number; end(): void }; buf: Uint8Array[] } = { buf: [] };
          sides.set(cli, side);
          void Bun.connect({ hostname: "127.0.0.1", port: b.port, socket: {
            open(srv) { side.peer = srv; for (const d of side.buf) srv.write(d); pairs.push({ a: cli, z: srv }); },
            data(_srv, d) { cli.write(d); },
            close() { cli.end(); },
          } });
        },
        data(cli, d) { const side = sides.get(cli); if (side?.peer) side.peer.write(d); else side?.buf.push(new Uint8Array(d)); },
        close(cli) { sides.get(cli)?.peer?.end(); sides.delete(cli); },
      },
      hostname: "127.0.0.1",
    });
    const relay = startRelay({ url: `ws://127.0.0.1:${proxy.port}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 } });
    const other = relayTo(b, KEYS.canary);
    try {
      await upOf(relay); await upOf(other);
      const a = await startPass(relay.port("sleep"));
      const c = await startPass(other.port("sleep"));
      a.cmd({ cmd: "call", id: "run" }); await a.wait("run", "run");
      c.cmd({ cmd: "call", id: "wait" }); await c.wait("waiting", "wait");
      for (const p of pairs.splice(0)) { p.a.end(); p.z.end(); }
      await until(() => relay.state().broker === "down", 2000);
      ok(await upOf(relay), "the relay is back through the proxy");
      await sleep(300);
      ok(!c.saw("run", "wait") && pool(b).background === 1, "the other brain is never handed the slot the call still holds: the broker kept it, the held took it back", b.snapshot());
      a.cmd({ cmd: "end", id: "run" });
      ok(await c.wait("run", "wait"), "and it goes on at the call's done");
      c.cmd({ cmd: "end", id: "wait" });
      await c.wait("ended", "wait");
      // The link cut again, the call ending while it is down (no reconnect for 1 s): the broker keeps its grant, and the
      // relay's synced on its next socket gives it back at once, not at KEEP_MS.
      a.cmd({ cmd: "call", id: "run2" }); await a.wait("run", "run2");
      c.cmd({ cmd: "call", id: "wait2" }); await c.wait("waiting", "wait2");
      refuse = true;
      for (const p of pairs.splice(0)) { p.a.end(); p.z.end(); }
      await until(() => relay.state().broker === "down", 2000);
      a.cmd({ cmd: "end", id: "run2" });
      await a.wait("ended", "run2");
      await sleep(1000);
      refuse = false;
      const back = performance.now();
      ok(await c.wait("run", "wait2", 4000), "a grant kept for a call that ended while the link was down is given back once the relay is back");
      const tookMs = performance.now() - back;
      ok(tookMs < 2500, `at once, on the relay's synced, not at KEEP_MS (${Math.round(tookMs)} ms)`, tookMs);
      c.cmd({ cmd: "end", id: "wait2" });
      await kill(a); await kill(c);
    } finally { await relay.stop(); await other.stop(); proxy.stop(true); }
  });
}

{
  // A live ask caught mid-ask by a loss (a broker that says hello and never answers it): kept as running, for `held`
  // on the next socket, not parked and answered own.
  const port0 = 18_800 + Math.floor(Math.random() * 150);
  const mute = Bun.serve({ port: port0, fetch: (req, srv) => srv.upgrade(req) ? undefined : new Response(null, { status: 400 }), websocket: { open(ws) { ws.send(JSON.stringify({ op: "hello", boot: "mute", idle_s: 30, max_waiting: 1024 })); }, message() {} }, hostname: "127.0.0.1" });
  const relay = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 }, graceMs: 300 });
  await upOf(relay);
  const port = relay.port("probe");
  port.attach(() => {});
  port.onMessage({ slot: "ask", id: "lv", base: BASE, model: "m", cls: "live" });
  await sleep(50);
  await mute.stop(true);
  await until(() => relay.state().broker === "down");
  await sleep(600);
  const b = startBroker(registry({ slots: 1 }), { port: port0, log: () => {} });
  try {
    await upOf(relay);
    ok(await until(() => pool(b).live === 1), "a live ask caught mid-ask by a loss is counted once a broker is back", { snap: b.snapshot(), s: relay.state() });
    port.detach();
  } finally { await relay.stop(); await b.stop(); }
}

{
  // An ask the broker has not yet answered when the socket is lost: told it waits at the loss, so its pass's own 1 s
  // bound never sends it to its own share inside the grace.
  const port0 = 18_850 + Math.floor(Math.random() * 90);
  const mute = Bun.serve({ port: port0, fetch: (req, srv) => srv.upgrade(req) ? undefined : new Response(null, { status: 400 }), websocket: { open(ws) { ws.send(JSON.stringify({ op: "hello", boot: "mute", idle_s: 30, max_waiting: 1024 })); }, message() {} }, hostname: "127.0.0.1" });
  const relay = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 } });
  await upOf(relay);
  const port = relay.port("probe");
  const got: { slot: string; id: string; at: number }[] = [];
  port.attach((m) => got.push({ ...m, at: performance.now() }));
  const t0 = performance.now();
  port.onMessage({ slot: "ask", id: "q", base: BASE, model: "m", cls: "background" });
  await mute.stop(true);
  ok(await until(() => got.some((m) => m.slot === "queued" && m.id === "q"), 1000), "an ask unanswered at a loss is told it waits", got);
  const told = (got.find((m) => m.slot === "queued")?.at ?? Infinity) - t0;
  ok(told < 400, `at the loss, before the relay's own 500 ms word (${Math.round(told)} ms)`, told);
  port.detach();
  await relay.stop();
}

await withBroker(registry({ slots: 1 }), async (b) => {
  // A live call past the broker's max_held on the socket: refused limit, kept as running, and counted once room frees.
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const port = relay.port("probe");
  port.attach(() => {});
  for (let i = 0; i <= 4096; i++) port.onMessage({ slot: "ask", id: `l${i}`, base: BASE, model: "m", cls: "live" });
  ok(await until(() => pool(b).live === 4096 && relay.state().own === 1, 10_000), "4096 live calls counted, the 4097th refused for the limit and kept as running", { snap: b.snapshot(), s: relay.state() });
  port.onMessage({ slot: "done", id: "l0" });
  await sleep(500);
  ok(pool(b).live === 4096, "and counted as one ends: the refused one sent again as held (one done, the count back at 4096)", { snap: b.snapshot(), s: relay.state() });
  port.detach();
  await relay.stop();
});

section("[11] the broker's list of bases; a refused key met after an outage");
{
  // A stand-in broker: its hello names one base and it never answers an ask, or names none and answers each ask "no
  // server". The relay answers a base outside the list itself, at once; and turns a broker's "no server" into own.
  let listed = true, away = false;
  const UNLISTED = "https://api.example.invalid/v1";
  const heard: { op: string; base?: string }[] = [];
  const socks = new Set<{ close(): void }>();
  const fake = Bun.serve({ port: 0, fetch: (req, srv) => away ? new Response(null, { status: 503 }) : srv.upgrade(req) ? undefined : new Response(null, { status: 400 }), websocket: {
    open(ws) { socks.add(ws); ws.send(JSON.stringify({ op: "hello", boot: "fake", idle_s: 30, max_waiting: 1024, ...(listed ? { servers: [{ name: "o", bases: [BASE], slots: 1 }] } : {}) })); },
    message(ws, msg) { const m = JSON.parse(String(msg)); heard.push(m); if (!listed && m.op === "ask") ws.send(JSON.stringify({ op: "no", id: m.id, why: "server" })); },
    close(ws) { socks.delete(ws); },
  }, hostname: "127.0.0.1" });
  const port0 = fake.port;
  const relay = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 } });
  try {
    await upOf(relay);
    const port = relay.port("probe");
    const got: { slot: string; id: string }[] = [];
    port.attach((m) => got.push(m));
    port.onMessage({ slot: "ask", id: "u", base: UNLISTED, model: "m", cls: "background" });
    ok(await until(() => got.some((m) => m.slot === "own" && m.id === "u"), 200), "a base outside the broker's list is its own share at once, from the relay, asked of no broker", got);
    port.onMessage({ slot: "ask", id: "big", base: BASE, model: "m".repeat(5000), cls: "background" });
    ok(await until(() => got.some((m) => m.slot === "own" && m.id === "big"), 200) && relay.state().broker === "up", "a frame too big for the broker (a 5 kB model) is answered own, never sent, the socket kept", { got, s: relay.state() });
    // The broker away: the last hello's list still answers an unlisted base at once, not after the grace (review pass 8).
    away = true;
    for (const w of [...socks]) w.close();
    await until(() => relay.state().broker !== "up", 2000);
    port.onMessage({ slot: "ask", id: "u2", base: UNLISTED, model: "m", cls: "background" });
    ok(await until(() => got.some((m) => m.slot === "own" && m.id === "u2"), 200), "the broker away, an unlisted base is its own share at once by the last hello's list", { got, s: relay.state() });
    away = false;
    await upOf(relay);
    await relay.stop();
    // Before any hello the list is unknown: an unlisted ask parks and a call on one runs; at the hello the ask is
    // answered own and neither reaches the broker (review pass 8: each told `no server`, the running one each socket).
    away = true;
    const r3 = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 } });
    const p3 = r3.port("probe");
    const got3: { slot: string; id: string }[] = [];
    p3.attach((m) => got3.push(m));
    p3.onMessage({ slot: "ask", id: "p", base: UNLISTED, model: "m", cls: "background" });
    p3.onMessage({ slot: "running", id: "q", base: UNLISTED, model: "m", cls: "background" });
    await sleep(100);
    const before = got3.filter((m) => m.slot === "own").length;
    away = false;
    await upOf(r3);
    ok(before === 0 && await until(() => got3.some((m) => m.slot === "own" && m.id === "p"), 500), "an unlisted ask parked before the hello is answered own at it", { before, got3 });
    await sleep(200);
    ok(!heard.some((m) => m.base === UNLISTED), "and no unlisted call reaches the broker, asked or held", heard.filter((m) => m.base === UNLISTED));
    p3.onMessage({ slot: "done", id: "q" });
    await sleep(100);
    ok(!heard.some((m) => m.op === "done"), "nor its done", heard.filter((m) => m.op === "done"));
    await r3.stop();
    listed = false;
    const r2 = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 } });
    await upOf(r2);
    const p2 = r2.port("probe");
    const got2: { slot: string; id: string }[] = [];
    p2.attach((m) => got2.push(m));
    p2.onMessage({ slot: "ask", id: "n", base: BASE, model: "m", cls: "background" });
    ok(await until(() => got2.some((m) => m.slot === "own" && m.id === "n"), 1000), "a broker that lists no bases and answers no server: own", got2);
    await r2.stop();
  } finally { await fake.stop(true); }
}

{
  // A refused key met only after an outage was said: named all the same.
  const port0 = 18_950 + Math.floor(Math.random() * 40);
  const logs: string[] = [];
  const relay = startRelay({ url: `ws://127.0.0.1:${port0}/v1/slots`, key: "slot_not-a-brain", log: (l) => logs.push(l), reconnectMs: { first: 50, max: 200 } });
  await until(() => logs.some((l) => /did not answer/.test(l)), 3000);
  const b = startBroker(registry({ slots: 1 }), { port: port0, log: () => {} });
  try {
    ok(await until(() => logs.some((l) => /refused this brain's key \(401\)/.test(l)), 5000), "a key refused only after an outage was said is named all the same", logs);
  } finally { await relay.stop(); await b.stop(); }
}

/** A TCP proxy to `to`: `cut()` ends every link through it (a link cut, both ends open); `refuse(on)` turns new links away. */
function linkTo(to: number) {
  let refusing = false;
  const pairs = new Set<{ end(): void }>();
  const sides = new Map<unknown, { peer?: { write(d: Uint8Array): number; end(): void }; buf: Uint8Array[] }>();
  const server = Bun.listen({
    port: 0, hostname: "127.0.0.1",
    socket: {
      open(cli) {
        if (refusing) { cli.end(); return; }
        const side: { peer?: { write(d: Uint8Array): number; end(): void }; buf: Uint8Array[] } = { buf: [] };
        sides.set(cli, side);
        pairs.add(cli);
        void Bun.connect({ hostname: "127.0.0.1", port: to, socket: {
          open(srv) { side.peer = srv; pairs.add(srv); for (const d of side.buf) srv.write(d); },
          data(_srv, d) { cli.write(d); },
          close(srv) { pairs.delete(srv); cli.end(); },
        } });
      },
      data(cli, d) { const side = sides.get(cli); if (side?.peer) side.peer.write(d); else side?.buf.push(new Uint8Array(d)); },
      close(cli) { pairs.delete(cli); sides.get(cli)?.peer?.end(); sides.delete(cli); },
    },
  });
  return { port: server.port, cut() { for (const p of [...pairs]) p.end(); pairs.clear(); }, refuse(on: boolean) { refusing = on; }, stop() { this.cut(); server.stop(true); } };
}

section("[12] the api's calls through the coordinator's socket (SMD-3379 PR 3b-2)");
ok(RELAY_URL === `ws://coordinator:8096${RELAY_PATH}`, "the api's default URL is the listener's port and path on the brain's network", RELAY_URL);
const RKEY = "relay-key-of-this-brain-0123";
/** An api, as far as its model calls go: the pass's child, with no relay channel, and the coordinator's socket's key and URL;
 *  `times`, the api socket's clocks a row asks for (TEST_RELAY_TIMES), the production ones where it gives none. */
const startApi = (port: number, over: Record<string, string> = {}, times?: Partial<RelayTimes>) => startPass(null, { relayEnv: false, env: { OB1_SLOT_RELAY_KEY: RKEY, OB1_SLOT_RELAY_URL: `ws://127.0.0.1:${port}${RELAY_PATH}`, ...(times ? { TEST_RELAY_TIMES: JSON.stringify(times) } : {}), ...over } });
const logsOf = (p: Pass) => p.evs.filter((e) => e.ev === "log").map((e) => e.line ?? "");
await withBroker(registry({ slots: 1 }), async (b) => {
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const llogs: string[] = [];
  let changes = 0;
  // The api's grace and the listener's keeping 1.5 s and 4.5 s here, not the production 2 s and 5 s (SMD-4715). The
  // check within the grace keeps its 1 s of slack and the keeping still runs 3 s past the grace; a reconnect after a cut
  // has 1.4 s within the grace, not 1.9 (SMD-4715 PR 2 review passes 1 and 2: a grace of 1 s halved the first, a keeping
  // of 3 s the second).
  const GRACE_MS = 1500, KEEP_MS = 4500;
  let listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: (l) => llogs.push(l), onChange: () => changes++, keepMs: KEEP_MS });
  const lport = listener.port;
  const url = (path = RELAY_PATH) => `http://127.0.0.1:${lport}${path}`;
  const statuses = [
    (await fetch(url())).status,
    (await fetch(url(), { headers: { "x-brain-key": "relay-key-of-another-brain" } })).status,
    (await fetch(url(), { headers: { "x-brain-key": RKEY } })).status,
    (await fetch(url("/v1/slots"), { headers: { "x-brain-key": RKEY } })).status,
  ];
  ok(statuses.join() === "401,401,426,404", "the listener refuses a socket with no key or another (401), a plain request with the key (426), another path (404)", statuses);
  ok(llogs.filter((l) => /refused for its key/.test(l)).length === 1, "and says a refused key once", llogs);
  const link = linkTo(lport);
  const api = await startApi(link.port, {}, { graceMs: GRACE_MS });
  ok(await until(() => listener.sockets() === 1) && changes >= 1, "the api dials the coordinator with the key, and the coordinator's row is told", { sockets: listener.sockets(), changes });
  ok(await until(() => logsOf(api).some((l) => /asks the host's slot broker through the coordinator/.test(l))), "and says it asks through the coordinator", logsOf(api));
  api.cmd({ cmd: "call", id: "a1" });
  ok(await api.wait("run", "a1") && await until(() => pool(b).background === 1), "an api background call runs on a broker grant", b.snapshot());
  api.cmd({ cmd: "call", id: "a2" });
  ok(await api.wait("waiting", "a2") && !api.saw("run", "a2") && pool(b).waiting.stable === 1, "a second waits at the broker", b.snapshot());
  api.cmd({ cmd: "call", id: "l1", cls: "live" });
  ok(await api.wait("run", "l1", 1000) && await until(() => pool(b).live === 1), "a live call runs at once, counted at the broker", b.snapshot());
  api.cmd({ cmd: "end", id: "l1" });
  ok(await api.wait("ended", "l1") && await until(() => pool(b).live === 0), "and done as it ends", b.snapshot());
  api.cmd({ cmd: "end", id: "a1" });
  ok(await api.wait("run", "a2"), "the api's first done, its second runs");
  api.cmd({ cmd: "call", id: "l2", cls: "live" });
  ok(await api.wait("run", "l2", 1000), "another live call runs at once");
  // A pass beside it: the brain's calls are one at the broker, whichever way they come.
  const pass1 = await startPass(relay.port("sleep"));
  pass1.cmd({ cmd: "call", id: "p1" });
  ok(await pass1.wait("waiting", "p1") && pool(b).waiting.stable === 1, "a pass's call waits behind the api's at the broker: one brain, both ways in", b.snapshot());
  api.cmd({ cmd: "call", id: "a4" });
  ok(await api.wait("waiting", "a4") && pool(b).waiting.stable === 2, "and an api call behind both", b.snapshot());
  // A link cut under a coordinator that stays (review pass 2 of 3b-2): the api's running calls kept counted, its waiting
  // call parked and asked again on its next socket — nothing handed to the pass meanwhile.
  link.cut();
  ok(await until(() => logsOf(api).some((l) => /coordinator's socket was lost/.test(l))), "the api says the socket was lost", logsOf(api));
  ok(await until(() => listener.sockets() === 1 && pool(b).waiting.stable === 2, 3000), "the api back on a new socket, its waiting call asked again", { sockets: listener.sockets(), pool: pool(b) });
  await sleep(300);
  ok(!pass1.saw("run", "p1") && !api.saw("run", "a4") && pool(b).live === 1 && pool(b).background === 1 && relay.state().grants === 2 && relay.state().own === 0,
    "nothing handed on: the api's running calls counted once throughout, its waiting call never on its own share", { pool: pool(b), relay: relay.state() });
  // The coordinator away longer (its links refused): the waiting call takes the api's own share past the grace, and
  // the coordinator gives back the api's calls past its keeping, the pass's call then taking the slot. `away` is taken
  // before the cut, so the lower bounds hold whatever the load: the loss, and the timers it starts, come after it.
  link.refuse(true);
  const away = performance.now();
  link.cut();
  api.cmd({ cmd: "call", id: "a5" });
  await sleep(500);
  ok(!api.saw("run", "a5") && !api.saw("run", "a4"), "within the grace, a new call waits for the next socket too");
  ok(await api.wait("run", "a4", 4000) && performance.now() - away >= GRACE_MS * 0.75 && await api.wait("run", "a5", 1000), "past the grace, the waiting calls take the api's own share", Math.round(performance.now() - away));
  ok(!pass1.saw("run", "p1") && pool(b).background === 1, "the api's calls still kept counted meanwhile", b.snapshot());
  ok(await pass1.wait("run", "p1", 6000) && performance.now() - away >= KEEP_MS * 0.9 && await until(() => pool(b).live === 0 && relay.state().grants === 1 && relay.state().own === 0),
    "past the keeping, the coordinator gives back what the api held, and the pass's call takes the slot", { ms: Math.round(performance.now() - away), pool: pool(b), relay: relay.state() });
  const at = performance.now();
  api.cmd({ cmd: "call", id: "a3" });
  ok(await api.wait("run", "a3", 800), "with no coordinator past the grace, an api call takes its own share at once", Math.round(performance.now() - at));
  link.refuse(false);
  ok(await until(() => listener.sockets() === 1, 5000), "the api dials again and the coordinator takes it");
  ok(await until(() => pool(b).live === 1 && pool(b).background === 5 && relay.state().own === 5, 3000), "every api call still running counted again, beside the pass's: the live call, the granted one, the three on its own share", { pool: pool(b), relay: relay.state() });
  for (const id of ["a2", "a3", "a4", "a5", "l2"]) api.cmd({ cmd: "end", id });
  ok(await api.wait("ended", "a4") && await api.wait("ended", "a3") && await api.wait("ended", "l2") && await until(() => pool(b).live === 0 && pool(b).background === 1 && relay.state().own === 0), "and each done as it ends", { pool: pool(b), relay: relay.state() });
  pass1.cmd({ cmd: "end", id: "p1" });
  await pass1.wait("ended", "p1");
  ok(await until(() => pool(b).background === 0 && relay.state().grants === 0), "and nothing is held after", { pool: pool(b), relay: relay.state() });
  // Past the most sockets: refused, said by the api, its calls on its own share.
  listener.stop({ detach: true });
  listener = serveRelay(relay, { key: RKEY, port: lport, hostname: "127.0.0.1", log: () => {}, maxSockets: 1 });
  ok(await until(() => listener.sockets() === 1, 5000), "the first api's socket back");
  const second = await startApi(lport);
  ok(await until(() => logsOf(second).some((l) => /holds its most sockets \(503\)/.test(l)), 5000) && listener.sockets() === 1, "a socket past the listener's most is refused (503), and the api says so", logsOf(second));
  second.cmd({ cmd: "call", id: "s1" });
  ok(await second.wait("run", "s1", 3000), "and its calls take its own share, past its start's grace");
  await kill(api);
  ok(await until(() => listener.sockets() === 1 && logsOf(second).some((l) => /asks the host's slot broker through the coordinator/.test(l)), 8000), "a killed api's socket closes at the coordinator, and its place is taken by the next to dial", { sockets: listener.sockets(), logs: logsOf(second) });
  await kill(second); await kill(pass1);
  ok(await until(() => listener.sockets() === 0), "and that one's closes as it is killed");
  listener.stop({ detach: true });
  link.stop();
  await relay.stop();
});
await withBroker(registry({ slots: 1 }), async (b) => {
  // A listener that gives every call back (its sockets cut, the relay living on), back at once: the api's waiting call
  // asked again on its next socket, its running one counted again; nothing left waiting.
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  let listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  const port = listener.port;
  const api = await startApi(port);
  await until(() => listener.sockets() === 1);
  api.cmd({ cmd: "call", id: "h1" });
  api.cmd({ cmd: "call", id: "h2" });
  ok(await api.wait("run", "h1") && await api.wait("waiting", "h2"), "one call on a grant, one waiting at the broker");
  listener.stop({ detach: true });
  listener = serveRelay(relay, { key: RKEY, port, hostname: "127.0.0.1", log: () => {} });
  ok(await until(() => listener.sockets() === 1 && pool(b).background === 1 && pool(b).waiting.stable === 1, 3000) && !api.saw("run", "h2"),
    "back at once: the running call counted again, the waiting one asked again, not on its own share", { pool: pool(b), relay: relay.state() });
  api.cmd({ cmd: "end", id: "h1" });
  ok(await api.wait("run", "h2", 3000), "and granted as the first ends");
  api.cmd({ cmd: "end", id: "h2" });
  ok(await api.wait("ended", "h2") && await until(() => pool(b).background === 0), "and given back as they end", b.snapshot());
  await kill(api);
  listener.stop({ detach: true });
  await relay.stop();
});
await withBroker(registry({ slots: 1 }), async (b) => {
  // A coordinator recreated while the api's call runs: the new one's first `synced` waits for the api's socket and its
  // calls named, so the slot is not handed to another brain meanwhile (review pass 1 of 3b-2: 4 calls on 2 slots, 3.5 s).
  const r1 = relayTo(b, KEYS.stable);
  await upOf(r1);
  let listener = serveRelay(r1, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  const port = listener.port;
  const api = await startApi(port);
  await until(() => listener.sockets() === 1);
  api.cmd({ cmd: "call", id: "s1" });
  ok(await api.wait("run", "s1") && await until(() => pool(b).background === 1), "the api's call on the brain's grant", b.snapshot());
  const canary = relayTo(b, KEYS.canary);
  await upOf(canary);
  const other = await startPass(canary.port("sleep"));
  other.cmd({ cmd: "call", id: "o1" });
  ok(await other.wait("waiting", "o1"), "another brain's call waits for the slot");
  // The coordinator's stop: its listener and its relay together, the api's call left to the broker's keeping.
  listener.stop();
  await r1.stop();
  const r2 = startRelay({ url: `ws://127.0.0.1:${b.port}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 }, syncWaitMs: 2500 });
  listener = serveRelay(r2, { key: RKEY, port, hostname: "127.0.0.1", log: () => {} });
  await upOf(r2);
  ok(await until(() => listener.sockets() === 1 && r2.state().own === 1, 3000), "the api's socket back on the new coordinator, its call named", r2.state());
  await sleep(800);
  ok(!other.saw("run", "o1") && pool(b).background === 1, "the other brain still waits: the slot is the api's call's, counted once", b.snapshot());
  api.cmd({ cmd: "end", id: "s1" });
  ok(await other.wait("run", "o1", 3000), "and is granted once the api's call ends");
  other.cmd({ cmd: "end", id: "o1" });
  ok(await other.wait("ended", "o1") && await until(() => pool(b).background === 0), "nothing held after", b.snapshot());
  for (const p of [api, other]) await kill(p);
  listener.stop({ detach: true });
  await r2.stop(); await canary.stop();
});
await withBroker(parseRegistry(`broker:\n  warm_s: 0\n  lease_s: 1\nservers:\n  ollama:\n    bases: [${BASE}]\n    slots: 1\n    reserve: 0\nbrains:\n  stable:\n    key: "${hashKey(KEYS.stable)}"\n`).registry!, async (b) => {
  // A grant the broker took back past its lease is not counted again at the api's next socket (review pass 1 of 3b-2),
  // and an api away past its grace and its doubling dials again within its bound. Its grace 1 s and its dials 100 ms
  // doubling to 400 here, not the production 2 s, and 250 ms to 1 s (SMD-4715).
  const times = { graceMs: 1000, reconnectMs: { first: 100, max: 400 } };
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  let listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  const port = listener.port;
  const api = await startApi(port, {}, times);
  await until(() => listener.sockets() === 1);
  api.cmd({ cmd: "call", id: "k1" });
  ok(await api.wait("run", "k1") && await until(() => pool(b).background === 1), "a grant, counted", b.snapshot());
  ok(await until(() => pool(b).background === 0 && relay.state().grants === 0, 4000), "taken back at the broker's lease, and by the relay", b.snapshot());
  await sleep(200);
  listener.stop({ detach: true });
  // Away its grace (1 s, its dials 100 ms apart) and then dials at about 1.1, 1.3, 1.7 and every 0.4 s after, the first
  // past the grace up to 100 ms early. Uncapped, they would come at about 1.6–1.7, 2.4–2.5 and 4.0–4.1 s: back at 2.8 s,
  // 0.3–0.4 s past the one and 1.2–1.3 s before the next, past the bound below, where a capped one is 0.4 s off at most
  // (SMD-4715 PR 2 review pass 1: back at 3 s, the uncapped dial came 1.1 s after, 0.2 s past it).
  await sleep(2800);
  listener = serveRelay(relay, { key: RKEY, port, hostname: "127.0.0.1", log: () => {} });
  const back = performance.now();
  ok(await until(() => listener.sockets() === 1, 3000) && performance.now() - back < times.reconnectMs.max + 500, "after 2.8 s away, the api dials again within its bound", Math.round(performance.now() - back));
  await sleep(300);
  ok(pool(b).background === 0 && relay.state().own === 0, "and the lapsed call is not counted again", { pool: pool(b), relay: relay.state() });
  api.cmd({ cmd: "end", id: "k1" });
  ok(await api.wait("ended", "k1"), "the call ends all the same");
  // A call re-named at a later socket (`running`, held at the broker) and then taken back is not counted again either
  // (review pass 2 of 3b-2).
  api.cmd({ cmd: "call", id: "k2" });
  ok(await api.wait("run", "k2") && await until(() => pool(b).background === 1), "a second grant, counted", b.snapshot());
  listener.stop({ detach: true });
  listener = serveRelay(relay, { key: RKEY, port, hostname: "127.0.0.1", log: () => {} });
  ok(await until(() => listener.sockets() === 1 && relay.state().own === 1, 3000), "re-named at the api's next socket", relay.state());
  ok(await until(() => pool(b).background === 0 && relay.state().own === 0, 4000), "taken back at the broker's lease", { pool: pool(b), relay: relay.state() });
  await sleep(200);
  listener.stop({ detach: true });
  listener = serveRelay(relay, { key: RKEY, port, hostname: "127.0.0.1", log: () => {} });
  ok(await until(() => listener.sockets() === 1, 3000), "the api back again");
  await sleep(300);
  ok(pool(b).background === 0 && relay.state().own === 0, "and the call taken back is not counted again", { pool: pool(b), relay: relay.state() });
  api.cmd({ cmd: "end", id: "k2" });
  await api.wait("ended", "k2");
  // A lapse while the api is away and its port kept: its re-sent `running` crosses the `lapsed` held for it, and is not
  // counted again (review pass 4 of 3b-2).
  const klink = linkTo(port);
  const api2 = await startApi(klink.port);
  await until(() => listener.sockets() === 2);
  api2.cmd({ cmd: "call", id: "k3" });
  ok(await api2.wait("run", "k3") && await until(() => pool(b).background === 1), "a grant through a link", b.snapshot());
  klink.refuse(true);
  klink.cut();
  ok(await until(() => pool(b).background === 0 && relay.state().grants === 0, 4000), "taken back at the lease while the api is away, its port kept", { pool: pool(b), relay: relay.state() });
  klink.refuse(false);
  ok(await until(() => listener.sockets() === 2, 3000), "the api back within the keeping");
  await sleep(400);
  ok(pool(b).background === 0 && relay.state().own === 0, "its running frame crossing the lapse is not counted again", { pool: pool(b), relay: relay.state() });
  api2.cmd({ cmd: "end", id: "k3" });
  await api2.wait("ended", "k3");
  await kill(api2);
  klink.stop();
  await kill(api);
  listener.stop({ detach: true });
  await relay.stop();
});
{
  // The held `synced` stays held across a broker socket lost before it was sent (review pass 2 of 3b-2): a stand-in broker
  // that drops the relay's first socket just after its hello.
  const ops: { op: string; conn: number }[] = [];
  let conns = 0;
  const fakeBroker = Bun.serve<{ n: number }, never>({
    port: 0, hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req, { data: { n: ++conns } }) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ op: "hello", brain: "stable", boot: "x", idle_s: 10, max_waiting: 1024, servers: [{ bases: [BASE] }] }));
        if (ws.data.n === 1) setTimeout(() => ws.close(1011, "cut"), 100);
      },
      message(ws, m) { const f = JSON.parse(String(m)); ops.push({ op: f.op, conn: ws.data.n }); if (f.op === "ping") ws.send(JSON.stringify({ op: "pong", id: f.id })); },
    },
  });
  const r = startRelay({ url: `ws://127.0.0.1:${fakeBroker.port}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 }, syncWaitMs: 2500 });
  ok(await until(() => conns >= 2 && r.state().broker === "up", 3000), "the relay back on its second socket");
  await sleep(500);
  const early = ops.filter((o) => o.op === "synced").length;
  r.apiBack?.();
  await sleep(400);
  ok(early === 0 && ops.some((o) => o.op === "synced" && o.conn === 2), `its first synced still held on the second socket, then sent once an api is back (${ops.map((o) => `${o.op}@${o.conn}`).join(", ")})`);
  await r.stop();
  void fakeBroker.stop(true);
}
{
  // A script with the key in its environment that does not ask for the socket (every one but the api) dials nothing,
  // and exits on its own (review pass 1 of 3b-2: the socket held it open).
  const script = join(DIR, "script.ts");
  writeFileSync(script, `import { installBackgroundSlots } from ${JSON.stringify(join(SP, "slots.ts"))};\ninstallBackgroundSlots({ url: "postgres://nobody@127.0.0.1:1/none", raw: "chat=1", connectS: 1, log: (l) => console.log(l), relaySocket: process.env.ASK === "1" });\n`);
  const exits = async (ask: string) => {
    const p = Bun.spawn([process.execPath, "--no-env-file", script], { env: { PATH: process.env.PATH ?? "", HOME: DIR, ASK: ask, OB1_SLOT_RELAY_KEY: RKEY, OB1_SLOT_RELAY_URL: "ws://127.0.0.1:1/v1/relay" }, stdout: "pipe", stderr: "pipe" });
    const exited = await Promise.race([p.exited.then(() => true), sleep(3000).then(() => false)]);
    if (!exited) { p.kill("SIGKILL"); await p.exited; }
    return { exited, out: await new Response(p.stdout).text() };
  };
  const [plain, asking] = [await exits("0"), await exits("1")];
  ok(plain.exited && !/coordinator/.test(plain.out) && !asking.exited, "a script with the key that does not ask for the socket dials nothing and exits on its own (one that asks is held open by it)", { plain, asking: asking.exited });
}
await withBroker(registry({ slots: 2 }), async (b) => {
  // An api process by its id (`x-relay-client`): a newer socket takes its open one's port (half-open), a socket closed
  // keeps its running calls counted 5 s for the next, and `bye` keeps nothing (review pass 2 of 3b-2).
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {}, keepMs: 1500 });
  const dial = (client: string) => new Promise<WebSocket>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${listener.port}${RELAY_PATH}`, { headers: { "x-brain-key": RKEY, "x-relay-client": client } } as unknown as string[]);
    ws.onopen = () => resolve(ws);
  });
  const running = (ws: WebSocket, id: string) => ws.send(JSON.stringify({ slot: "running", id, base: BASE, model: "m", cls: "background" }));
  const w1 = await dial("client-one-0001");
  let w1Closed = 0;
  w1.onclose = (ev) => { w1Closed = ev.code; };
  running(w1, "r1");
  ok(await until(() => pool(b).background === 1), "a running call counted", b.snapshot());
  const w2 = await dial("client-one-0001");
  ok(await until(() => w1Closed === 4001) && listener.sockets() === 1 && relay.state().own === 1 && pool(b).background === 1,
    "the same api's newer socket takes its open one's port, that one closed: the call counted once", { w1Closed, sockets: listener.sockets(), relay: relay.state() });
  w2.close();
  await sleep(700);
  ok(pool(b).background === 1, "its socket closed, the call kept counted", b.snapshot());
  ok(await until(() => pool(b).background === 0 && relay.state().own === 0, 2000), "and given back past the keeping", b.snapshot());
  const w3 = await dial("client-two-0002");
  running(w3, "r2");
  ok(await until(() => pool(b).background === 1), "another api's call counted", b.snapshot());
  w3.send(JSON.stringify({ slot: "bye", id: "" }));
  w3.close();
  ok(await until(() => pool(b).background === 0, 500), "an api that says bye keeps nothing past its close", b.snapshot());
  // Back within the keeping: a call it no longer names is given back at its `named`, one it names kept.
  const w4 = await dial("client-three-03");
  running(w4, "k1"); running(w4, "k2");
  ok(await until(() => pool(b).background === 2), "two calls counted", b.snapshot());
  w4.close();
  await sleep(200);
  const w5 = await dial("client-three-03");
  running(w5, "k1");
  w5.send(JSON.stringify({ slot: "named", id: "" }));
  ok(await until(() => pool(b).background === 1 && relay.state().own === 1), "back within the keeping, the call it still names kept, the one it does not given back", b.snapshot());
  w5.close();
  listener.stop({ detach: true });
  await relay.stop();
});
await withBroker(registry({ slots: 2 }), async (b) => {
  // A call that ends while the api is away is given back at its next socket's `named`; an ask the relay has granted,
  // asked again, is answered `go` again (review pass 2 of 3b-2).
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  const link = linkTo(listener.port);
  const api = await startApi(link.port);
  await until(() => listener.sockets() === 1);
  api.cmd({ cmd: "call", id: "n1" });
  api.cmd({ cmd: "call", id: "n2", cls: "live" });
  ok(await api.wait("run", "n1") && await api.wait("run", "n2", 1000) && await until(() => pool(b).background === 1 && pool(b).live === 1), "a grant and a live call, counted", b.snapshot());
  link.refuse(true);
  link.cut();
  await sleep(200);
  api.cmd({ cmd: "end", id: "n2" });
  ok(await api.wait("ended", "n2"), "the live call ends while the api is away");
  await sleep(300);
  link.refuse(false);
  ok(await until(() => listener.sockets() === 1 && pool(b).live === 0, 3000) && pool(b).background === 1 && relay.state().grants === 1,
    "back within the keeping, the api's named gives back the call that ended meanwhile, and keeps the one still running", { pool: pool(b), relay: relay.state() });
  api.cmd({ cmd: "end", id: "n1" });
  await api.wait("ended", "n1");
  ok(await until(() => pool(b).background === 0), "and that one given back as it ends", b.snapshot());
  await kill(api);
  // The relay's own: an id asked again after its grant.
  const p = relay.port("api#9");
  const got: { slot: string; id: string }[] = [];
  p.attach((m) => got.push(m));
  p.onMessage({ slot: "ask", id: "g1", base: BASE, model: "m", cls: "background" });
  ok(await until(() => got.some((m) => m.slot === "go" && m.id === "g1")), "a grant", got);
  p.onMessage({ slot: "ask", id: "g1", base: BASE, model: "m", cls: "background" });
  ok(await until(() => got.filter((m) => m.slot === "go" && m.id === "g1").length === 2) && !got.some((m) => m.slot === "own"), "asked again, answered go again, not own", got);
  p.detach();
  link.stop();
  listener.stop({ detach: true });
  await relay.stop();
});
await withBroker(parseRegistry(`broker:\n  warm_s: 0\n  lease_s: 1\nservers:\n  ollama:\n    bases: [${BASE}]\n    slots: 2\n    reserve: 0\nbrains:\n  stable:\n    key: "${hashKey(KEYS.stable)}"\n`).registry!, async (b) => {
  // Review pass 3 of 3b-2, with frames as the api sends them: a half-open socket's asks withdrawn at its takeover, a
  // `lapsed` said while a port is kept delivered at the api's return, and a coordinator's stop withdrawing the asks.
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  let listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  const port = listener.port;
  const dial = (client: string, heard: { slot: string; id: string }[] = []) => new Promise<WebSocket>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${RELAY_PATH}`, { headers: { "x-brain-key": RKEY, "x-relay-client": client } } as unknown as string[]);
    ws.onmessage = (ev) => heard.push(JSON.parse(String(ev.data)));
    ws.onopen = () => resolve(ws);
  });
  const send = (ws: WebSocket, f: object) => ws.send(JSON.stringify(f));
  const h1: { slot: string; id: string }[] = [];
  const w1 = await dial("client-five-005", h1);
  send(w1, { slot: "running", id: "x1", base: BASE, model: "m", cls: "background" });
  send(w1, { slot: "running", id: "x2", base: BASE, model: "m", cls: "background" });
  send(w1, { slot: "ask", id: "q1", base: BASE, model: "m", cls: "background" });
  ok(await until(() => h1.some((m) => m.slot === "queued" && m.id === "q1")) && pool(b).background === 2 && pool(b).waiting.stable === 1, "two calls running fill the slots, a third asks and waits", b.snapshot());
  const h2: { slot: string; id: string }[] = [];
  const w2 = await dial("client-five-005", h2);
  send(w2, { slot: "running", id: "x1", base: BASE, model: "m", cls: "background" });
  send(w2, { slot: "running", id: "x2", base: BASE, model: "m", cls: "background" });
  send(w2, { slot: "ask", id: "q1", base: BASE, model: "m", cls: "background" });
  send(w2, { slot: "named", id: "" });
  await sleep(300);
  ok(!h2.some((m) => m.slot === "own") && pool(b).waiting.stable === 1 && relay.state().asks === 1 && pool(b).background === 2,
    "the same api's newer socket, the old one half-open: its ask asked again waits, not answered own, and is counted once", { h2, pool: pool(b), relay: relay.state() });
  // The calls' leases run out (lease_s 1) while the api's socket is closed and its port kept: told at its return.
  send(w2, { slot: "done", id: "q1" });
  w2.close();
  ok(await until(() => pool(b).background === 0, 4000), "the broker takes the calls back at its lease, the port kept", b.snapshot());
  const h3: { slot: string; id: string }[] = [];
  const w3 = await dial("client-five-005", h3);
  ok(await until(() => h3.filter((m) => m.slot === "lapsed").length === 2), "back within the keeping, the api is told of each lapse said meanwhile", h3);
  w3.close();
  // A coordinator's stop: the api's asks withdrawn at the broker, not left to be granted into a socket that is gone.
  const w4 = await dial("client-six-0006");
  send(w4, { slot: "running", id: "y1", base: BASE, model: "m", cls: "background" });
  send(w4, { slot: "running", id: "y2", base: BASE, model: "m", cls: "background" });
  send(w4, { slot: "ask", id: "y3", base: BASE, model: "m", cls: "background" });
  ok(await until(() => pool(b).waiting.stable === 1), "an api ask waiting", b.snapshot());
  listener.stop();
  ok(await until(() => !pool(b).waiting.stable && pool(b).background === 2, 1000), "the coordinator's stop withdraws its asks, its running calls left counted", b.snapshot());
  await relay.stop();
});
{
  // A coordinator that takes the connection and never opens the socket: dropped at the dial's bound and dialled again
  // (review pass 3 of 3b-2). The bound 1 s here, not the production 3 s (SMD-4715).
  const sink = Bun.listen({ port: 0, hostname: "127.0.0.1", socket: { data() {} } });
  const api = await startApi(sink.port, {}, { dialMs: 1000 });
  ok(await until(() => logsOf(api).some((l) => /did not open the socket within 1 s/.test(l)), 3000), "a dial not open within its bound is dropped, said", logsOf(api));
  await kill(api);
  sink.stop(true);
}
await withBroker(registry({ slots: 1 }), async (b) => {
  // At the api's start, and within a grace after a loss (review pass 3 of 3b-2): a call made before the socket opens waits
  // for it, and a coordinator back late in the grace is found by the grace's quick dials, its parked asks not on the own
  // share. The grace 1.5 s and its dials 50 ms apart here, not the production 2 s and 100 ms (SMD-4715); back 200 ms
  // before its end, as at those.
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  const link = linkTo(listener.port);
  link.refuse(true);
  const api = await startApi(link.port, {}, { graceMs: 1500, graceRetryMs: 50 });
  api.cmd({ cmd: "call", id: "s1" });
  await sleep(500);
  link.refuse(false);
  ok(await api.wait("run", "s1", 2000) && await until(() => relay.state().grants === 1 && relay.state().own === 0),
    "a call made before the api's first socket opens waits for it, and runs on a grant", relay.state());
  api.cmd({ cmd: "call", id: "s2" });
  ok(await api.wait("waiting", "s2"), "a second waits at the broker");
  link.refuse(true);
  link.cut();
  await sleep(1300);
  link.refuse(false);
  await sleep(300);
  ok(!api.saw("run", "s2") && relay.state().own === 0 && pool(b).waiting.stable === 1, "back 1.3 s into its 1.5 s grace: found before it ends, the parked call asked again, not on the own share", { pool: pool(b), relay: relay.state() });
  api.cmd({ cmd: "end", id: "s1" });
  ok(await api.wait("run", "s2", 3000), "and granted as the first ends");
  api.cmd({ cmd: "end", id: "s2" });
  await api.wait("ended", "s2");
  await kill(api);
  link.stop();
  listener.stop({ detach: true });
  await relay.stop();
});
{
  // A `go` for a call the api is not waiting on is given back at once (review pass 3 of 3b-2).
  const frames: { slot?: string; id?: string }[] = [];
  const stub = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: { open(ws) { ws.send(JSON.stringify({ slot: "go", id: "b999" })); }, message(_ws, m) { frames.push(JSON.parse(String(m))); } },
  });
  const api = await startApi(stub.port as number);
  ok(await until(() => frames.some((f) => f.slot === "done" && f.id === "b999"), 3000), "a go for no call waiting is answered done", frames);
  await kill(api);
  void stub.stop(true);
}
{
  // A dead api socket the relay keeps telling things — a `back` at each new broker socket — is dropped at the listener's
  // own idle bound all the same, by what it hears, and its call given back past the keeping (review pass 4 of 3b-2).
  const bport = 19_200 + Math.floor(Math.random() * 300);
  let bk = startBroker(registry({ slots: 2 }), { port: bport, log: () => {} });
  const relay = startRelay({ url: `ws://127.0.0.1:${bport}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 } });
  await upOf(relay);
  const listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {}, idleS: 2, keepMs: 1000 });
  let upgraded = false;
  const raw = await Bun.connect({ hostname: "127.0.0.1", port: listener.port, socket: { data(_s, d) { if (/^HTTP\/1\.1 101/.test(String(d))) upgraded = true; } } });
  raw.write(`GET ${RELAY_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nx-brain-key: ${RKEY}\r\nx-relay-client: dead-api-0001\r\n\r\n`);
  ok(await until(() => upgraded && listener.sockets() === 1), "a socket taken");
  // A client frame, masked as a client's must be: `running` for one call.
  const frame = (text: string) => {
    const body = new TextEncoder().encode(text);
    const mask = new Uint8Array([1, 2, 3, 4]);
    const head = body.length < 126 ? new Uint8Array([0x81, 0x80 | body.length]) : new Uint8Array([0x81, 0x80 | 126, body.length >> 8, body.length & 255]);
    const out = new Uint8Array(head.length + 4 + body.length);
    out.set(head); out.set(mask, head.length);
    body.forEach((x, i) => { out[head.length + 4 + i] = x ^ mask[i % 4]; });
    return out;
  };
  raw.write(frame(JSON.stringify({ slot: "running", id: "d1", base: BASE, model: "m", cls: "background" })));
  ok(await until(() => pool(bk).background === 1), "its call counted", bk.snapshot());
  // Then nothing from it, while the broker restarts every second: each new socket's hello says `back` to every port, and
  // Bun's own idle clock, reset by each, would never drop it. Until it is dropped, 7.5 s at most; its bound 2 s here
  // (before SMD-4715: restarts every 1.5 s for a full 7.5 s, a bound of 4 s).
  const t0 = performance.now();
  let dropped = 0;
  while (!dropped && performance.now() - t0 < 7500) {
    await sleep(1000);
    await bk.stop();
    bk = startBroker(registry({ slots: 2 }), { port: bport, log: () => {} });
    await upOf(relay);
    if (listener.sockets() === 0) dropped = performance.now() - t0;
  }
  ok(dropped > 0 && dropped < 5000, "the silent socket dropped near its 2 s bound, the relay's frames to it notwithstanding", Math.round(dropped));
  ok(await until(() => (pool(bk).background ?? 0) === 0 && relay.state().own === 0, 3000), "and its call given back past the keeping", { pool: pool(bk), relay: relay.state() });
  raw.end();
  listener.stop({ detach: true });
  await relay.stop();
  await bk.stop();
}
{
  // The held `synced`'s bound is the first hello's, kept across a broker socket lost before it, not begun again at the
  // next (review pass 5 of 3b-2).
  const ops: { op: string; at: number }[] = [];
  let conns = 0;
  const t0 = performance.now();
  const fakeBroker = Bun.serve<{ n: number }, never>({
    port: 0, hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req, { data: { n: ++conns } }) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ op: "hello", brain: "stable", boot: "x", idle_s: 10, max_waiting: 1024, servers: [{ bases: [BASE] }] }));
        if (ws.data.n === 1) setTimeout(() => ws.close(1011, "cut"), 1200);
      },
      message(ws, m) { const f = JSON.parse(String(m)); ops.push({ op: f.op, at: performance.now() - t0 }); if (f.op === "ping") ws.send(JSON.stringify({ op: "pong", id: f.id })); },
    },
  });
  const r = startRelay({ url: `ws://127.0.0.1:${fakeBroker.port}/v1/slots`, key: KEYS.stable, log: () => {}, reconnectMs: { first: 50, max: 200 }, syncWaitMs: 2000 });
  ok(await until(() => ops.some((o) => o.op === "synced"), 4000), "its synced sent at the bound, no api come");
  const at = ops.find((o) => o.op === "synced")!.at;
  ok(conns >= 2 && at < 2700, `at the first hello's bound (about 2 s), not 2 s after the second socket's (${Math.round(at)} ms, ${conns} sockets)`);
  await r.stop();
  void fakeBroker.stop(true);
}
await withBroker(registry({ slots: 2 }), async (b) => {
  // A kept port gives way to a new api when no name is free, its calls given back; and a resumed socket that ends before
  // naming its calls does not renew the keeping (review pass 5 of 3b-2).
  const relay = relayTo(b, KEYS.stable);
  await upOf(relay);
  const listener = serveRelay(relay, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {}, maxSockets: 2, keepMs: 1000 });
  const dial = (client: string) => new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${listener.port}${RELAY_PATH}`, { headers: { "x-brain-key": RKEY, "x-relay-client": client } } as unknown as string[]);
    ws.onopen = () => resolve(ws);
    ws.onclose = () => reject(new Error("closed"));
  });
  const running = (ws: WebSocket, id: string) => ws.send(JSON.stringify({ slot: "running", id, base: BASE, model: "m", cls: "background" }));
  const a = await dial("crash-loop-0001");
  running(a, "a1");
  const c2 = await dial("crash-loop-0002");
  running(c2, "c1");
  ok(await until(() => pool(b).background === 2), "two apis' calls counted", b.snapshot());
  a.close(); c2.close();
  await sleep(100);
  const fresh = await dial("crash-loop-0003").catch(() => null);
  ok(!!fresh && await until(() => pool(b).background === 1), "both names kept, a new api takes the oldest kept one's, whose call is given back", b.snapshot());
  fresh?.close();
  await sleep(1200);
  ok(pool(b).background === 0, "and the rest given back past the keeping", b.snapshot());
  // Resumed, closed before its named: the keeping ends at its first deadline.
  const k1 = await dial("one-way-00001");
  running(k1, "k1");
  ok(await until(() => pool(b).background === 1), "a call counted", b.snapshot());
  k1.close();
  await sleep(600);
  const k2 = await dial("one-way-00001");
  k2.close();
  await sleep(600);
  ok(pool(b).background === 0, "a resumed socket closed before its named does not renew the keeping: given back at its first end", b.snapshot());
  listener.stop({ detach: true });
  await relay.stop();
});
{
  // The api's own refusals: another key (named), no coordinator listening (said), a key too short (never dialled).
  const relayless = startRelay({ url: "ws://127.0.0.1:1/v1/slots", key: KEYS.stable, log: () => {}, graceMs: 0 });
  const downSince = relayless.state().since;
  const listener = serveRelay(relayless, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  // A frame past 4096 bytes that a pass's checks take — a base within its 2048-character bound, 2030 of them non-ASCII — keeps the socket (review pass 1 of 3b-2).
  const raw = new WebSocket(`ws://127.0.0.1:${listener.port}${RELAY_PATH}`, { headers: { "x-brain-key": RKEY } } as unknown as string[]);
  let rawClosed = false;
  raw.onclose = () => { rawClosed = true; };
  await until(() => raw.readyState === 1);
  raw.send(JSON.stringify({ slot: "running", id: "big", base: `http://h/${"é".repeat(2030)}`, model: "m", cls: "background" }));
  ok(await until(() => relayless.state().own === 1, 1000) && !rawClosed, "a frame past 4096 bytes, of a base within its 2048-character bound and mostly non-ASCII, is taken, the socket kept", { own: relayless.state().own, rawClosed });
  raw.close();
  const wrong = await startApi(listener.port, { OB1_SLOT_RELAY_KEY: "relay-key-of-another-brain" }, { graceMs: 1000 });
  ok(await until(() => logsOf(wrong).some((l) => /refused OB1_SLOT_RELAY_KEY \(401\)/.test(l)), 5000), "an api with another key names it (401)", logsOf(wrong));
  wrong.cmd({ cmd: "call", id: "w1" });
  ok(await wrong.wait("run", "w1", 3000), "and its calls take its own share, past its start's grace");
  listener.stop({ detach: true });
  const nobody = await startApi(listener.port);
  ok(await until(() => logsOf(nobody).some((l) => /does not answer at/.test(l)), 5000), "an api with no coordinator listening says so", logsOf(nobody));
  const short = await startApi(listener.port, { OB1_SLOT_RELAY_KEY: "short-key" });
  ok(await until(() => logsOf(short).some((l) => /shorter than 16 characters/.test(l))) && !logsOf(short).some((l) => /does not answer/.test(l)), "an api with a key too short says so, and dials nothing", logsOf(short));
  for (const p of [wrong, nobody, short]) await kill(p);
  ok(relayless.state().broker === "down" && relayless.state().since === downSince, "a broker never reached is down since the relay began, not since its last failed dial (review pass 1 of 3b-2)", { since: relayless.state().since, downSince });
  await relayless.stop();
}
{
  // A coordinator that takes the socket and then says nothing: the api drops it, and dials again.
  // Beside it, an api idle on a real listener as long and more: its pings answered, never dropped. Both apis' silence
  // bound is SILENT_MS here, the half-open listener's idle bound as long, not the production 10 s each (SMD-4715).
  const SILENT_MS = 3000;
  const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })), websocket: { message() {}, sendPings: false } });
  const relayless = startRelay({ url: "ws://127.0.0.1:1/v1/slots", key: KEYS.stable, log: () => {}, graceMs: 0 });
  const listener = serveRelay(relayless, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {} });
  // And a half-open one: a socket upgraded with the key that then sends nothing, not even a pong (review pass 1 of 3b-2).
  const halfOpen = serveRelay(relayless, { key: RKEY, port: 0, hostname: "127.0.0.1", log: () => {}, idleS: SILENT_MS / 1000 });
  let upgraded = false;
  const rawSock = await Bun.connect({ hostname: "127.0.0.1", port: halfOpen.port, socket: { data(_s, d) { if (/^HTTP\/1\.1 101/.test(String(d))) upgraded = true; } } });
  rawSock.write(`GET ${RELAY_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nx-brain-key: ${RKEY}\r\n\r\n`);
  // Taken, seen before the apis start: two children's starts under a starved CPU took up to 2.6 s of its 3 s bound
  // (SMD-4715 PR 2 review pass 1).
  ok(await until(() => upgraded && halfOpen.sockets() === 1), "the half-open socket is taken", { upgraded, sockets: halfOpen.sockets() });
  // Started at once, so the idle one's ping clock runs beside the silent one's, whatever a start under load takes.
  const [api, idle] = await Promise.all([startApi(fake.port as number, {}, { silenceMs: SILENT_MS }), startApi(listener.port, {}, { silenceMs: SILENT_MS })]);
  ok(await until(() => [api, idle].every((p) => logsOf(p).some((l) => /asks the host's slot broker through the coordinator/.test(l))), 3000), "the api's socket opens", logsOf(api));
  ok(await until(() => logsOf(api).some((l) => l.includes(`lost (silent for ${SILENT_MS / 1000} s)`)), SILENT_MS + 4000), "a socket silent its bound is dropped, said", logsOf(api));
  // A tick past the silent one's drop (the api's pings are a third of the bound apart): an idle socket unanswered would
  // be dropped by now.
  await sleep(SILENT_MS / 3 + 500);
  ok(!logsOf(idle).some((l) => /lost/.test(l)) && listener.sockets() === 1, "an idle socket the coordinator answers is kept as long", logsOf(idle));
  ok(halfOpen.sockets() === 0, "a socket that says nothing at all is dropped by the listener at its idle bound, its calls with it", halfOpen.sockets());
  halfOpen.stop({ detach: true });
  await kill(api); await kill(idle);
  listener.stop({ detach: true }); await relayless.stop();
  void fake.stop(true);
}

rmSync(DIR, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

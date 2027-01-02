#!/usr/bin/env bun
/**
 * coordinator.ts — the brain's coordinator, first form (SMD-3476, the first
 * step of docs/brain-coordinator.md's "Order"): one process that runs the
 * core passes OB1_PASSES names, each a child of its own, run again after it
 * ends on its own by db/supervise.ts.
 *
 * Why. Each pass was its own compose service — `sleep`, the workers
 * profile's `extract` and `consolidate`, and `board-sync` — with its own
 * profile, restart and status, and `sleep` and the workers' followers were
 * kept apart by the scheduler's refusal and the docs. Now one owner starts
 * them, so the two never run together by construction (the record's rows 9
 * and 10, option a of SMD-3215).
 *
 * What runs. OB1_PASSES, a list of `sleep`, `workers` and `board-sync`
 * (commas or spaces). `workers` is the two followers, `extract` and
 * `consolidate`; named beside `sleep`, `workers` is left out and the log
 * says so: the scheduler runs extraction and consolidation itself.
 * `board-sync` passes at its start and at each trigger, every
 * OB1_BOARD_SYNC_INTERVAL seconds (300) on the coordinator's clock, where
 * the tool kept a loop of its own before (supervise's `every`); the clock
 * reads the setting from this process's environment — compose's in the
 * stack, the shell's from a checkout, never a .env file. A name that is no
 * pass is left out the same way, the rest still run. None named, none run,
 * and the coordinator waits for its stop. A change needs the coordinator
 * recreated (`up -d coordinator`), which `up -d` does when its environment
 * changes. Each pass's settings are the ones its own service took, its
 * command line the one that service ran.
 *
 * Users. Run as root (the container), each child runs as a user of its own —
 * CHILDREN's uid, gid the same — with its own HOME, and with only its own
 * settings: the shared environment, less every setting another child owns,
 * plus its own (childEnv). So a child reads neither another's settings nor,
 * by /proc/<pid>/environ, another's environment. The coordinator itself
 * holds them all (the record's "Credentials" names that cost). Run as anyone
 * else, from a checkout, each child runs as that user, and the log says so.
 * Each HOME is made afresh (makeHome), and OB1_SLEEP_DUMP_DIR, a directory
 * directly in /var/lib/ob1 — the `sleep-dumps` volume — is handed to sleep's
 * user, the dumps a root-run scheduler left there included (handDumpDir).
 *
 * Its row (SMD-3476 PR 3). `heartbeat:coordinator` in ob1_config
 * (brain-info.ts's CoordinatorValue): the passes asked for, and each child's
 * heartbeat key and state — starting, running, waiting to run again (the
 * next try's seconds), held by a guard (its kind), stopped — stamped on each
 * change, every MIN_STAMP_EVERY_S, and ended at the stop. The status surface
 * reads it beside the passes' own rows, so a pass asked for that wrote no row
 * shows as missing, and a coordinator that stopped as stale. With no
 * database it is left unwritten, the passes running on. The row is one
 * coordinator's at a time, by an id of its process: a second started beside a
 * live one writes nothing over it, says so, and takes it over once it is
 * ended or stale; one of the same host (a container restarted after a hard
 * stop) at once.
 *
 * An outage said (SMD-5704). Every MIN_STAMP_EVERY_S it reads the passes'
 * rows, and a pass that has waited on its model server or decision tier for
 * OB1_OUTAGE_NOTICE_MINUTES (15) is said by an open item in the brain, closed
 * once the pass is back: db/outage-notice.ts, which keeps the count in
 * ob1_config so a restart goes on from it. 0 opens none. With no database
 * there is no watch.
 *
 * Output. Each child's lines go to this process's, after `[<name>] `.
 *
 * Signals. Its handlers are installed before anything else. Each SIGTERM or
 * SIGINT goes on to every child, whose own rules apply (the first stops it
 * after the work in hand, the second hard), and a SIGHUP (a checkout run's
 * terminal closed) goes on as a SIGTERM; once all have ended, it exits 0.
 * Each child is in a process group of its own, so a terminal's Ctrl-C is one
 * signal to it, not two.
 *
 * Exit codes: 0 once stopped. It never exits on a child's behalf: a child it
 * cannot start (a uid the runtime does not map, say) is said and tried again
 * on supervise's clock.
 *
 * The code. In the stack it runs from the server image (deploy/compose.yaml,
 * .dockerignore's allow-list), so the passes are the release's own and no
 * checkout is mounted; from a checkout, the checkout's.
 *
 * A one-off. `coordinator.ts run <extract|consolidate|sleep|board-sync>
 * [args…]` runs that pass's script once with `args` in place of the pass's
 * own, as its user with only its settings, as the coordinator would — a
 * `--status`, a `--switch-key`, a backlog, a `--accept` — and exits with its
 * code (`compose run --rm --no-deps coordinator db/coordinator.ts run extract
 * --status`). A key given to that one run (`-e OB1_WORKER_KEY`) is the one it
 * names itself by.
 */

import type { SQL } from "bun";
import { chmodSync, lchownSync, lstatSync, mkdtempSync, readdirSync, rmSync, type Stats } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { followerKey, STAMP_TIMEOUT_MS, supervise, type FollowerState, type Supervisor } from "./supervise.ts";
import { RELAY_PATH, RELAY_PORT, serveRelay, startRelay, type Relay, type RelayListener } from "./slot-relay.ts";
import { NOTICE_SETTING, noticeSeconds, watchOutages } from "./outage-notice.ts";
import { API_ORIGIN, dispatchSettings, N8N_ORIGIN, readWorkflows, startDispatch, TRIGGER_KEY_ENV, type Dispatcher } from "./dispatch.ts";
import { COORDINATE_KEY_ENV, DISPATCH_KEY_ENV, DISPATCH_PATH, DISPATCH_PORT, offProxy } from "../server-portable/dispatch.ts";
import { pluginNames } from "../server-portable/plugin-names.ts";
import { relayKeyProblem } from "../server-portable/slots.ts";
import { andList, consoleWriter, readNumber, wrapperLine, type Writer } from "./cli.ts";
import { BOARD_INTERVAL_RULE, DEFAULT_BOARD_INTERVAL_S, MIN_STAMP_EVERY_S, rowWriter } from "./pass-stamp.ts";
import { closeThenExit, databaseUrlIfAny, openSql } from "./connect.ts";
import { COORDINATOR_KEY, COORDINATOR_PASSES, STALE_AFTER_INTERVALS, type Coordinated, type CoordinatorValue } from "../server-portable/brain-info.ts";

const HERE = import.meta.dir;

/** The names OB1_PASSES takes: the ones the coordinator's row names (brain-info.ts), so the reader and this agree. */
export const PASSES = COORDINATOR_PASSES;
export type Pass = (typeof PASSES)[number];

export type ChildName = Coordinated;

/** What the coordinator knows of a child: who it runs as, what it owns, its guards and its command line. */
export type Child = {
  /** Its name, which is its heartbeat's worker too (db/pass-stamp.ts). */
  name: ChildName;
  /** Its user and group, when the coordinator runs as root. */
  uid: number;
  /** The settings it alone is handed — with any other child naming the same. */
  own: readonly string[];
  requireKey: boolean;
  /** Settings that must be decimal digits (empty: the pass's default). */
  digits: readonly string[];
  /** Its argv after `bun <script>`, from its own environment. */
  args(env: Record<string, string | undefined>): string[];
  /** A trigger's period in ms, from its own environment: the child is sent TRIGGER_SIGNAL that often, a pass each (SMD-3476). None, it is sent none. */
  every?(env: Record<string, string | undefined>): number | undefined;
  script: string;
};

/** The settings the claim workers and the scheduler share: the key a follower names itself by, and the list it is found in. */
const WORKER_OWN = ["OB1_WORKER_KEY", "MCP_ACCESS_KEYS"] as const;

/** A setting, or the pass's default when it is unset or empty. */
const or = (env: Record<string, string | undefined>, name: string, fallback: string): string => env[name] || fallback;

/** board-sync's trigger period, as OB1_BOARD_SYNC_INTERVAL gives it, trimmed: the tool's default unset or blank. */
const boardInterval = (env: Record<string, string | undefined>): string => env.OB1_BOARD_SYNC_INTERVAL?.trim() || String(DEFAULT_BOARD_INTERVAL_S);
/**
 * The clock's period in ms, by the tool's own rule (BOARD_INTERVAL_RULE); none
 * for a value it refuses, which the tool then refuses itself and is held —
 * a clock never runs a period past setInterval's bound or under 10 s.
 */
const boardEvery = (env: Record<string, string | undefined>): number | undefined => {
  const s = readNumber("OB1_BOARD_SYNC_INTERVAL", boardInterval(env), BOARD_INTERVAL_RULE);
  return typeof s === "number" ? s * 1000 : undefined;
};

const SLEEP_DIGITS = [
  "OB1_SLEEP_CAPTURE", "OB1_SLEEP_ABORT_AFTER", "OB1_SLEEP_REEMBED_SHARE", "OB1_SLEEP_MAX_WAIT", "OB1_SLEEP_RESCAN", "OB1_SLEEP_POLL", "OB1_SLEEP_WORKERS",
  "OB1_SLEEP_STATEMENT_TIMEOUT", "OB1_SLEEP_WORK_MEM", "OB1_SLEEP_MAINTENANCE_WORK_MEM",
] as const;

/** The children, by name: uids from 1101, clear of the CI runner's 1001 (a checkout's files' owner there). */
export const CHILDREN: Record<ChildName, Child> = {
  "board-sync": {
    name: "board-sync", uid: 1101, script: "sync-linear.ts",
    own: ["LINEAR_API_KEY", "OB1_LINEAR_INITIATIVE", "OB1_BOARD_SYNC_INTERVAL", "LINEAR_COMMENT_API_KEY", "OB1_FINDINGS_POST_CAP"],
    requireKey: false, digits: [],
    // One process, a pass at its start and at each of the coordinator's triggers (SMD-3476), where the tool kept
    // a clock of its own (--loop). The interval goes to it as --interval, so its heartbeat's period is the clock's
    // whatever a checkout's .env says; a value it does not take (not whole seconds, under 10, past setInterval's
    // bound) runs no clock, and the tool refuses it, held as any refusal is. The findings cap it reads and refuses too.
    args: (env) => ["--trigger", "--interval", boardInterval(env)],
    every: boardEvery,
  },
  extract: {
    name: "extract", uid: 1102, script: "extract-entities.ts",
    own: [...WORKER_OWN, "OB1_EXTRACT_FOLLOW", "OB1_EXTRACT_WORKERS"],
    requireKey: true, digits: ["OB1_EXTRACT_FOLLOW", "OB1_EXTRACT_WORKERS"],
    args: (env) => ["--follow", ...(env.OB1_EXTRACT_FOLLOW ? [env.OB1_EXTRACT_FOLLOW] : []), "--workers", or(env, "OB1_EXTRACT_WORKERS", "1")],
  },
  consolidate: {
    name: "consolidate", uid: 1103, script: "consolidate.ts",
    own: [...WORKER_OWN, "OB1_CONSOLIDATE_FOLLOW", "OB1_CONSOLIDATE_WORKERS"],
    requireKey: true, digits: ["OB1_CONSOLIDATE_FOLLOW", "OB1_CONSOLIDATE_WORKERS"],
    args: (env) => ["--follow", ...(env.OB1_CONSOLIDATE_FOLLOW ? [env.OB1_CONSOLIDATE_FOLLOW] : []), "--workers", or(env, "OB1_CONSOLIDATE_WORKERS", "1")],
  },
  sleep: {
    name: "sleep", uid: 1104, script: "sleep.ts",
    own: [...WORKER_OWN, ...SLEEP_DIGITS, "OB1_SLEEP_DUMP_DIR", "OB1_SLEEP_RETAG"],
    requireKey: true, digits: SLEEP_DIGITS,
    args: (env) => [
      "--follow",
      "--capture", or(env, "OB1_SLEEP_CAPTURE", "20"),
      "--abort-after", or(env, "OB1_SLEEP_ABORT_AFTER", "60"),
      "--reembed-share", or(env, "OB1_SLEEP_REEMBED_SHARE", "120"),
      "--max-wait", or(env, "OB1_SLEEP_MAX_WAIT", "60"),
      "--rescan", or(env, "OB1_SLEEP_RESCAN", "3600"),
      "--poll", or(env, "OB1_SLEEP_POLL", "5"),
      "--workers", or(env, "OB1_SLEEP_WORKERS", "1"),
      "--statement-timeout", or(env, "OB1_SLEEP_STATEMENT_TIMEOUT", "300"),
      "--work-mem", or(env, "OB1_SLEEP_WORK_MEM", "4"),
      "--maintenance-work-mem", or(env, "OB1_SLEEP_MAINTENANCE_WORK_MEM", "64"),
      ...(env.OB1_SLEEP_DUMP_DIR ? ["--dump-dir", env.OB1_SLEEP_DUMP_DIR] : []),
      // Re-tag in the periods, on unless set off (SMD-2298 PR 4b-3): a word other than on or off sleep refuses (2), as it
      // refuses a flag's bad value, and one starting with -- its flag scanner does.
      ...(env.OB1_SLEEP_RETAG ? ["--retag", env.OB1_SLEEP_RETAG] : []),
    ],
  },
};

/** Every setting some child owns: handed to no child that does not. */
export const OWNED: ReadonlySet<string> = new Set(Object.values(CHILDREN).flatMap((c) => c.own));
/**
 * The longest the coordinator's first `synced` waits for the api to name its calls, above the api's 1 s redial. What it
 * holds is the broker's to keep: a closed coordinator's grants, KEEP_MS (5 s) from that close — so a recreate whose new
 * relay reaches the broker more than about 4 s after the old one's close hands the api's calls' slots on until the api
 * names them (review pass 2 of 3b-2).
 */
export const SYNC_WAIT_MS = 2500;

/**
 * The coordinator's own settings, handed to no child. PORT is the server's, which no pass reads. The slot broker's URL
 * and key are the brain's own to the host's broker (SMD-3379 PR 3b-1): only the coordinator holds them, and its
 * children ask through it (docs/brain-coordinator.md, row 2); OB1_SLOT_RELAY_KEY is its listener's and the api's
 * (PR 3b-2), no pass's; the outage notice's set time is the watch's, which only the coordinator keeps (SMD-5704).
 * The dispatch's settings (SMD-5504) are its own as well: the dispatch key its listener
 * checks, the trigger key it sends to n8n, the `coordinate` key it reports a run's end with, and OB1_PLUGINS, whose
 * workflow files it reads: no pass runs a plugin, and compose hands the passes no plugin setting. So is
 * BUN_CONFIG_MAX_HTTP_REQUESTS, how many calls this process's fetch makes at once, which the dispatch's calls to n8n
 * need above Bun's own 256 (compose sets it; a pass keeps Bun's).
 */
export const COORDINATOR_OWN: readonly string[] = ["OB1_PASSES", "PORT", "OB1_SLOT_BROKER_URL", "OB1_SLOT_BROKER_KEY", "OB1_SLOT_RELAY_KEY", DISPATCH_KEY_ENV, TRIGGER_KEY_ENV, COORDINATE_KEY_ENV, "OB1_PLUGINS", "BUN_CONFIG_MAX_HTTP_REQUESTS", NOTICE_SETTING];

/**
 * The relay's settings, where both are set: the broker's WebSocket URL and the brain's key to it; null where neither
 * is, and no child is started with a channel; a `problem` to say where one is unset or the URL is no ws:// or wss://
 * one, and no relay either. Pure.
 */
export function relaySettings(env: Record<string, string | undefined>): { url: string; key: string } | { problem: string } | null {
  const url = env.OB1_SLOT_BROKER_URL?.trim(), key = env.OB1_SLOT_BROKER_KEY?.trim();
  if (!url && !key) return null;
  if (!url || !key) return { problem: `coordinator: ${url ? "OB1_SLOT_BROKER_KEY" : "OB1_SLOT_BROKER_URL"} is unset beside ${url ? "OB1_SLOT_BROKER_URL" : "OB1_SLOT_BROKER_KEY"} — no slot relay; the passes keep their own shares` };
  let u: URL | null = null;
  try { u = new URL(url); } catch { u = null; }
  if (!u || (u.protocol !== "ws:" && u.protocol !== "wss:")) return { problem: `coordinator: OB1_SLOT_BROKER_URL is no ws:// or wss:// URL — no slot relay; the passes keep their own shares` };
  return { url, key };
}

export type Plan = {
  /** The children to run, in the order they start. */
  children: Child[];
  /** What the log says of the list: names left out, and why. */
  lines: string[];
};

/** Read OB1_PASSES: the children it names, each once, `sleep` winning over `workers`; a COMPOSE_PROFILES that still names a retired profile is said. Pure. */
export function planPasses(raw: string | undefined, profiles?: string): Plan {
  const named = [...new Set((raw ?? "").split(/[\s,]+/).filter(Boolean))];
  const lines: string[] = [];
  for (const name of named.filter((n) => !(PASSES as readonly string[]).includes(n))) {
    lines.push(`coordinator: OB1_PASSES names '${name}', which is no pass (${PASSES.join(", ")}) — it is left out, the rest run`);
  }
  const has = (p: Pass) => named.includes(p);
  if (has("sleep") && has("workers")) {
    lines.push("coordinator: OB1_PASSES names both sleep and workers, which never run together — sleep runs, and it runs extraction and consolidation itself; take workers out of OB1_PASSES to say so");
  }
  const children: Child[] = [];
  if (has("board-sync")) children.push(CHILDREN["board-sync"]);
  if (has("sleep")) children.push(CHILDREN.sleep);
  else if (has("workers")) children.push(CHILDREN.extract, CHILDREN.consolidate);
  if (children.length === 0) {
    lines.push(`coordinator: OB1_PASSES names no pass, so none runs — name them in deploy/.env (${PASSES.join(", ")}) and recreate the coordinator (up -d coordinator)`);
  }
  // The profiles the passes were before SMD-3476: named there, they now start nothing.
  const retired = [...new Set((profiles ?? "").split(",").map((p) => p.trim()))].filter((p) => (PASSES as readonly string[]).includes(p));
  if (retired.length) {
    lines.push(`coordinator: COMPOSE_PROFILES names ${andList(retired)}, a profile no longer (SMD-3476) — it starts nothing; the coordinator runs what OB1_PASSES names, so name ${retired.length === 1 ? "it" : "them"} there and take ${retired.length === 1 ? "it" : "them"} out of COMPOSE_PROFILES`);
  }
  return { children, lines };
}

/** A child's environment: the shared one, less every setting another child owns and the coordinator's own, plus `extra`. Pure. */
export function childEnv(child: Child, env: Record<string, string | undefined>, extra: Record<string, string> = {}): Record<string, string> {
  const mine = new Set(child.own);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || COORDINATOR_OWN.includes(name) || (OWNED.has(name) && !mine.has(name))) continue;
    out[name] = value;
  }
  return { ...out, ...extra };
}

/** The prefix of a child's HOME: each coordinator start, and each one-off, makes a fresh one beneath it (makeHome), when it runs as root. */
export function childHome(child: Child): string {
  return `/tmp/ob1-${child.name}-`;
}

/** A child's HOME when its own cannot be made: a path nothing makes, so no config is read from a directory another child can write (the shared /tmp). */
const NO_HOME = "/nonexistent/ob1-home";

/** The dump volume's mount point: OB1_SLEEP_DUMP_DIR is handed to sleep's user only as a directory directly in it. */
const DUMP_ROOT = "/var/lib/ob1";

/** What is at `path`, its own kind and not a link's target's; null when nothing is. */
function kindAt(path: string): Stats | null {
  try { return lstatSync(path); } catch { return null; }
}

/**
 * Hand a directory, and the regular files in it, to `uid`: OB1_SLEEP_DUMP_DIR,
 * only a directory directly in DUMP_ROOT — every directory above it root's,
 * so no child can put a link on the path — and never through a link itself,
 * the files by lchown, links among them skipped: root following one a child
 * planted would hand it any file in the container. Said, never thrown.
 */
function handDumpDir(dir: string | undefined, uid: number, err: (line: string) => void): void {
  if (!dir) return;
  const path = resolve(dir);
  if (dirname(path) !== DUMP_ROOT) {
    err(`coordinator: ${path} is not a directory directly in ${DUMP_ROOT}, so it stays as it is — sleep, uid ${uid}, can write only one it owns: name ${DUMP_ROOT}/sleep-dumps, the volume, in OB1_SLEEP_DUMP_DIR`);
    return;
  }
  if (!kindAt(path)?.isDirectory()) return;
  try {
    lchownSync(path, uid, uid);
    for (const entry of readdirSync(path)) {
      const file = join(path, entry);
      if (kindAt(file)?.isFile()) lchownSync(file, uid, uid);
    }
  } catch (e) {
    err(`coordinator: could not hand ${path} to sleep's user ${uid} (${(e as Error).message}) — the scheduler says if it cannot write there`);
  }
}

/** The directory a sleep command line's --dump-dir names, in either form (`--dump-dir DIR`, `--dump-dir=DIR`). */
function dumpDirArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dump-dir") return args[i + 1];
    if (args[i].startsWith("--dump-dir=")) return args[i].slice("--dump-dir=".length);
  }
  return undefined;
}

/**
 * A HOME of the child's own: a directory made afresh beneath childHome's
 * prefix — by root, mode 0700, then handed to its uid — so nothing another
 * child set up in the shared /tmp (a directory at a path it guessed, a
 * .bunfig.toml in it) is ever a pass's HOME. NO_HOME, said, when it cannot be
 * made: never /tmp itself.
 */
function makeHome(child: Child, err: (line: string) => void): string {
  try {
    const home = mkdtempSync(childHome(child));
    lchownSync(home, child.uid, child.uid);
    return home;
  } catch (e) {
    err(`coordinator: could not make a HOME of uid ${child.uid}'s own (${(e as Error).message}) — the pass runs with HOME=${NO_HOME}, which does not exist`);
    return NO_HOME;
  }
}

/** Remove a HOME a child owned: root takes back each directory in it first (no capability to write past a mode), links never followed. Said, never thrown. */
function removeHome(home: string, err: (line: string) => void): void {
  const takeBack = (dir: string): void => {
    lchownSync(dir, 0, 0);
    // Root's now, so root may set its mode: a child's 0000 would bar the readdir (no DAC capability).
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir)) {
      const at = join(dir, entry);
      if (kindAt(at)?.isDirectory()) takeBack(at);
    }
  };
  try {
    if (!kindAt(home)?.isDirectory()) return;
    takeBack(home);
    rmSync(home, { recursive: true, force: true });
  } catch (e) {
    err(`coordinator: could not remove ${home} (${(e as Error).message})`);
  }
}

/** The HOMEs earlier starts left for `child` in this container's /tmp, which outlives a restart: removed before a new one is made. */
function removeOldHomes(child: Child, err: (line: string) => void): void {
  const base = childHome(child).slice("/tmp/".length);
  let names: string[];
  try { names = readdirSync("/tmp"); } catch { return; }
  for (const name of names) if (name.startsWith(base) && /^\w{6}$/.test(name.slice(base.length))) removeHome(join("/tmp", name), err);
}

/** How a child is started: its argv, its environment, its user, the HOME made for it. */
type Launch = { cmd: string[]; env: Record<string, string>; /** Its user, its group the same. */ uid?: number; home?: string };

/**
 * What coordinate() and runOnce() both start a child with: as root
 * (`asRoot`), a HOME of its own and (sleep) its dump directory handed over,
 * from its command line's --dump-dir or OB1_SLEEP_DUMP_DIR; its settings
 * alone; `args`, or the pass's own from those settings; no .env read, no
 * install.
 */
function launch(child: Child, env: Record<string, string | undefined>, args: readonly string[] | null, asRoot: boolean, say: (line: string) => void): Launch {
  const home = asRoot ? makeHome(child, say) : undefined;
  const cenv = childEnv(child, env, home === undefined ? {} : { HOME: home });
  const argv = args ?? child.args(cenv);
  if (asRoot && child.name === "sleep") for (const dir of new Set([dumpDirArg(argv), env.OB1_SLEEP_DUMP_DIR])) handDumpDir(dir, child.uid, say);
  return {
    cmd: [process.execPath, "--no-install", "--no-env-file", resolve(HERE, child.script), ...argv],
    env: cenv,
    ...(asRoot ? { uid: child.uid } : {}),
    ...(home !== undefined && home !== NO_HOME ? { home } : {}),
  };
}

/** The passes OB1_PASSES asks for, those it takes alone, each once, in its order: what the coordinator's row names. Pure. */
export function askedPasses(raw: string | undefined): Pass[] {
  return [...new Set((raw ?? "").split(/[\s,]+/))].filter((n): n is Pass => (PASSES as readonly string[]).includes(n));
}

/**
 * The coordinator's row (brain-info.ts's CoordinatorValue): the passes asked
 * for, and each child it runs — its heartbeat's key, its state, and the
 * seconds since it began it and, waiting, to its next try, both counted back
 * from `now`, the stamp's own time. A child not yet started is `starting`. Its
 * relay, where it has one: the broker's state and for how long, and the api's
 * sockets where it listens for them. Pure.
 */
export function coordinatorValue(o: {
  id: string;
  host: string;
  passes: readonly Pass[];
  children: readonly Child[];
  keys: ReadonlyMap<ChildName, string | null>;
  states: ReadonlyMap<ChildName, FollowerState>;
  now: number;
  everyS: number;
  ended?: boolean;
  /** Its relay's state and when it began (Date.now()), and the api's sockets where it listens for them. */
  relay?: { broker: "up" | "down"; since: number; sockets?: number } | null;
}): CoordinatorValue {
  const secs = (ms: number) => Math.max(0, Math.round(ms / 1000));
  const children: CoordinatorValue["children"] = {};
  for (const c of o.children) {
    const s = o.states.get(c.name);
    const key = o.keys.get(c.name);
    const base = { ...(key ? { key } : {}), for_s: s === undefined ? 0 : secs(o.now - s.since) };
    children[c.name] = s === undefined ? { ...base, state: "starting" }
      : s.state === "waiting" ? { ...base, state: "waiting", in_s: Math.min(86_400, secs(s.next - o.now)), code: Math.max(0, Math.min(255, s.code)), tries: s.tries }
      : s.state === "held" ? { ...base, state: "held", refused: s.refused }
      : { ...base, state: s.state };
  }
  const r = o.relay;
  const relay = r ? { relay: { broker: r.broker, for_s: secs(o.now - r.since), ...(r.sockets === undefined ? {} : { sockets: r.sockets }) } } : {};
  return { v: 1, id: o.id, host: o.host, every_s: o.everyS, passes: [...o.passes], children, ...relay, ...(o.ended ? { ended: true as const } : {}) };
}

/**
 * The row's writer: pass-stamp.ts's rowWriter — on each change, every
 * `everyS`, and once more ended, one bounded write at a time, a failure said
 * once — with this statement. The passes never wait on it.
 *
 * The row is one coordinator's at a time (review pass 3): a write replaces a
 * row of its own `id` or its own `host`, or one ended, stale or not JSON —
 * never another live coordinator's. So a second started beside the stack's (a
 * one-off `compose run coordinator`, CI's held cases, each a container of its
 * own) neither rewrites its children nor, at its stop, ends its row; it says
 * so once, and takes the row over when the other's is ended or goes stale.
 * The host (review pass 4): a container restarted after a hard stop keeps
 * its hostname, so its next process takes over the row the last left live at
 * once, rather than three intervals later. Two runs from checkouts on one
 * machine share a host, and so the row.
 */
function coordinatorRow(o: { sql: SQL | null; id: string; host: string; value: (ended: boolean) => CoordinatorValue; everyS: number; timeoutMs: number; err: (line: string) => void }): { changed(): void; end(): Promise<void> } {
  const sql = o.sql;
  if (sql === null) return { changed() {}, async end() {} };
  const staleS = STALE_AFTER_INTERVALS * o.everyS;
  return rowWriter({
    value: o.value,
    everyS: o.everyS,
    timeoutMs: o.timeoutMs,
    // An object, not JSON text: Bun binds a string to jsonb as a JSON string (test-live [3]).
    // The CASE keeps a value that is not JSON from reaching the cast.
    write: async (value) => ((await sql`INSERT INTO ob1_config (key, value) VALUES (${COORDINATOR_KEY}, (${value}::jsonb)::text)
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
                WHERE CASE WHEN ob1_config.value IS JSON OBJECT
                           THEN ob1_config.value::jsonb->>'id' IS NOT DISTINCT FROM ${o.id}
                                OR ob1_config.value::jsonb->>'host' IS NOT DISTINCT FROM ${o.host}
                                OR ob1_config.value::jsonb->'ended' = 'true'::jsonb
                                OR ob1_config.updated_at < now() - make_interval(secs => ${staleS})
                           ELSE true END
              RETURNING 1 AS wrote`) as unknown[]).length > 0,
    failed: (e) => o.err(`coordinator: could not stamp ${COORDINATOR_KEY} (${e.message}) — the passes run on, and it is tried again at the next change and every ${o.everyS} s`),
    declined: () => o.err(`coordinator: ${COORDINATOR_KEY} is another live coordinator's, from another host, so this one's state is not stamped — two coordinators run their passes twice; this one takes the row over once the other's ends or goes stale (${staleS} s unstamped)`),
  });
}

export type CoordinatorOptions = {
  env?: Record<string, string | undefined>;
  sql: SQL | null;
  /** Run each child as its own user: true as root. */
  asOwnUsers?: boolean;
  /** The children to run in place of OB1_PASSES's: db/test-coordinator.ts's planted pair. */
  children?: readonly Child[];
  writer?: Writer;
  /** The row's period and each write's bound: MIN_STAMP_EVERY_S and STAMP_TIMEOUT_MS unless a test drives them faster. */
  rowEveryS?: number;
  stampTimeoutMs?: number;
  /** The host its row names: this machine's (os.hostname), unless a test plants another. */
  host?: string;
  /** The slot relay in place of the one OB1_SLOT_BROKER_URL would open: a test's, or null for none. */
  relay?: Relay | null;
  /** The port the api's listener takes, where OB1_SLOT_RELAY_KEY is set: RELAY_PORT unless a test asks for another (0, any free). */
  relayPort?: number;
  /** The outage watch's period: MIN_STAMP_EVERY_S unless a test drives it faster. */
  noticeEveryS?: number;
  /** The dispatch's own, where OB1_DISPATCH_KEY is set: its port (DISPATCH_PORT; 0, any free), n8n's and the REST core's origins, the plugins' directory and the waits of the start's ask, each the stack's unless a test plants another. */
  dispatch?: { port?: number; n8n?: string; api?: string; pluginsDir?: string; probeWaitsMs?: readonly number[] };
};

/** Start the children OB1_PASSES names; `done` settles with 0 once a stop has ended them all and the row says so. */
export function coordinate(opts: CoordinatorOptions): Supervisor {
  const env = opts.env ?? process.env;
  const writer = opts.writer ?? consoleWriter;
  const plan: Plan = opts.children ? { children: [...opts.children], lines: [] } : planPasses(env.OB1_PASSES, env.COMPOSE_PROFILES);
  for (const line of plan.lines) writer.err(line);
  const asRoot = opts.asOwnUsers ?? false;
  if (plan.children.length) {
    const who = plan.children.map((c) => (asRoot ? `${c.name} (uid ${c.uid})` : c.name));
    writer.err(`coordinator: runs ${andList(who)}${asRoot ? "" : " — not root, so each as this process's user, not its own"}`);
  }
  // Its own row (SMD-3476 PR 3): what it runs and each child's state, which the status surface reads beside the passes' own.
  const passes = askedPasses(env.OB1_PASSES);
  const states = new Map<ChildName, FollowerState>();
  const keys = new Map<ChildName, string | null>();
  const everyS = opts.rowEveryS ?? MIN_STAMP_EVERY_S;
  const id = crypto.randomUUID();
  const host = opts.host ?? hostname();
  // Declared before the row, whose value reads them: a stamp before they are set reads none.
  let relay: Relay | null = null;
  let listener: RelayListener | null = null;
  const row = coordinatorRow({
    sql: opts.sql,
    id,
    host,
    everyS,
    timeoutMs: opts.stampTimeoutMs ?? STAMP_TIMEOUT_MS,
    err: writer.err,
    value: (ended) => coordinatorValue({ id, host, passes, children: plan.children, keys, states, now: Date.now(), everyS, ended, relay: relayMark(relay, listener) }),
  });
  // A pass that has waited on its model server or decision tier past the set time, said by an open item (SMD-5704).
  const notice = opts.sql === null ? null : noticeSeconds(env[NOTICE_SETTING]);
  if (notice?.line) writer.err(notice.line);
  const outages = opts.sql === null || !notice || notice.seconds === null ? null
    : watchOutages({ sql: opts.sql, noticeS: notice.seconds, everyS: opts.noticeEveryS ?? MIN_STAMP_EVERY_S, err: writer.err, timeoutMs: opts.stampTimeoutMs ?? STAMP_TIMEOUT_MS });
  // The host's slot broker, through this process alone (SMD-3379 PR 3b-1): each child started with a channel to it,
  // and, where OB1_SLOT_RELAY_KEY is set, the api with a socket to it on the brain's network (PR 3b-2).
  const listenKey = env.OB1_SLOT_RELAY_KEY?.trim() || null;
  // Said for a key that will not do as well, by listenForApi; but no relay held open for an api that cannot come.
  const rs = plan.children.length || listenKey ? relaySettings(env) : null;
  if (rs && "problem" in rs) writer.err(rs.problem);
  // With the api's sockets listened for, the first hello's `synced` waits for the api's calls to be named (review pass 1 of 3b-2).
  const listening = !!listenKey && relayKeyProblem(listenKey) === null;
  relay = opts.relay !== undefined ? opts.relay : rs && "url" in rs ? startRelay({ url: rs.url, key: rs.key, log: writer.err, onChange: () => row.changed(), ...(listening ? { syncWaitMs: SYNC_WAIT_MS } : {}) }) : null;
  if (relay && plan.children.length) writer.err(`coordinator: the passes ask the host's slot broker through this process (OB1_SLOT_BROKER_URL), their own shares while it is away`);
  listener = listenKey ? listenForApi(relay, listenKey, opts.relayPort ?? RELAY_PORT, writer.err, () => row.changed(), env.OB1_LISTEN_HOST?.trim() || undefined) : null;
  // Not listening after all (the port taken, the key no good): no api is coming, so the held `synced` goes now — and with
  // no pass either, the relay is held for no one, and closed (review pass 5 of 3b-2).
  if (listening && !listener) relay?.apiBack?.();
  if (!listener && !plan.children.length && relay && opts.relay === undefined) { void relay.stop(); relay = null; }
  // The dispatch's listener (SMD-5504), where OB1_DISPATCH_KEY is set: listenForRuns, below.
  const dispatcher = listenForRuns(env, opts.dispatch ?? {}, writer.err);
  const children = plan.children.map((child) => {
    if (asRoot) removeOldHomes(child, writer.err);
    const l = launch(child, env, null, asRoot, writer.err);
    if (relay) l.env.OB1_SLOT_RELAY = "ipc";
    const every = child.every?.(l.env);
    keys.set(child.name, followerKey(child.name, l.env));
    return supervise({
      worker: child.name,
      cmd: l.cmd,
      ...(l.uid === undefined ? {} : { uid: l.uid, gid: l.uid }),
      ...(every === undefined ? {} : { every }),
      label: `[${child.name}] `,
      requireKey: child.requireKey,
      digits: child.digits,
      env: l.env,
      sql: opts.sql,
      writer,
      onState: (state) => {
        states.set(child.name, state);
        row.changed();
      },
      ...(relay ? { ipc: relay.port(child.name) } : {}),
    });
  });
  row.changed();
  const stopped = new AbortController();
  const ended = children.length
    ? Promise.all(children.map((c) => c.done))
    : new Promise<void>((settle) => stopped.signal.addEventListener("abort", () => settle(), { once: true }));
  // The relay last: its close starts the broker's keeping of the api's calls, which the next coordinator's hello must
  // reach within (review pass 2 of 3b-2: the row's write after it lengthened that gap).
  // The dispatch is the first thing stopped once the passes have ended: what still waits then is answered
  // COORDINATOR_STOPPED. It took no new run from the moment the stop was asked for (below).
  const done = ended.then(() => dispatcher?.stop()).then(() => listener?.stop()).then(() => outages?.stop()).then(() => row.end()).then(() => relay?.stop()).then(() => 0);
  return {
    done,
    stop(signal) {
      // No run is started that the stop would then abandon: a request from here on is refused (STOPPING), while the
      // runs in flight go on to their answers for as long as the passes take to end.
      dispatcher?.quiesce();
      stopped.abort();
      for (const c of children) c.stop(signal);
    },
  };
}

/** The relay's mark for the coordinator's row: the broker's state and its start, and the api's sockets where it listens. */
export function relayMark(relay: Relay | null, listener: RelayListener | null) {
  if (!relay) return null;
  const st = relay.state();
  return { broker: st.broker, since: st.since, ...(listener ? { sockets: listener.sockets() } : {}) };
}

/**
 * The api's listener (SMD-3379 PR 3b-2): OB1_SLOT_RELAY_KEY set, the api asks the broker through this process too,
 * over a socket on the brain's network (slot-relay.ts's serveRelay). None — said, the api's calls on its own shares —
 * where no broker is named, the key will not do (too short, or not printable ASCII), or the port is taken.
 */
function listenForApi(relay: Relay | null, key: string, port: number, err: (line: string) => void, onChange: () => void, host?: string): RelayListener | null {
  const own = "the api's model calls keep its own shares (OB1_BACKGROUND_SLOTS)";
  if (!relay) { err(`coordinator: OB1_SLOT_RELAY_KEY is set, but no broker is named here (OB1_SLOT_BROKER_URL and OB1_SLOT_BROKER_KEY) — not listening; ${own}`); return null; }
  const problem = relayKeyProblem(key);
  if (problem) { err(`coordinator: ${problem} — not listening; ${own}. Mint one: openssl rand -hex 32`); return null; }
  try {
    // OB1_LISTEN_HOST where set, as the servers: a checkout's coordinator kept to one address (review pass 5 of 3b-2).
    const l = serveRelay(relay, { key, port, log: err, onChange, ...(host ? { hostname: host } : {}) });
    err(`coordinator: the api asks the host's slot broker through this process too, on :${l.port}${RELAY_PATH} (OB1_SLOT_RELAY_KEY)`);
    return l;
  } catch (e) {
    err(`coordinator: could not listen on :${port} for the api (${(e as Error).message}) — ${own}`);
    return null;
  }
}

/**
 * The dispatch's listener (SMD-5504 PR 1; db/dispatch.ts): OB1_DISPATCH_KEY set, the REST core asks this process to
 * start each run it opens, and this starts the workflow's trigger in n8n, waits, answers, and reports an end its answer
 * did not carry. None, and nothing said, where the key is unset: the passes run as before. None, said, where one of the
 * other two is unset, a key of the three will not do or the port is taken: a workflow operation then answers
 * UNAVAILABLE, and every core operation is served as before.
 */
function listenForRuns(env: Record<string, string | undefined>, o: NonNullable<CoordinatorOptions["dispatch"]>, err: (line: string) => void): Dispatcher | null {
  const settings = dispatchSettings(env);
  if (settings === null) return null;
  if ("problem" in settings) { err(settings.problem); return null; }
  const port = o.port ?? DISPATCH_PORT;
  const host = env.OB1_LISTEN_HOST?.trim() || undefined;
  // The two calls it makes go to n8n and the REST core direct, whatever proxy this process's environment names: the
  // trigger key and the `coordinate` key ride on them (server-portable/dispatch.ts, offProxy). Bun reads the setting at each call.
  const origins = [o.n8n ?? N8N_ORIGIN, o.api ?? API_ORIGIN];
  const direct = offProxy(origins, process.env.NO_PROXY, process.env.no_proxy);
  for (const name of ["NO_PROXY", "no_proxy"]) process.env[name] = direct;
  try {
    const { startable, lines } = readWorkflows(o.pluginsDir ?? join(HERE, "../plugins"), pluginNames(env.OB1_PLUGINS));
    for (const line of lines) err(line);
    const d = startDispatch({ ...settings, workflows: startable, port, log: err, ...(host ? { hostname: host } : {}), n8n: origins[0]!, api: origins[1]!, probeKey: true, ...(o.probeWaitsMs ? { probeWaitsMs: o.probeWaitsMs } : {}) });
    const names = [...startable.keys()];
    err(`coordinator: starts the runs the REST core asks for, on :${d.port}${DISPATCH_PATH} (${DISPATCH_KEY_ENV}) — ${names.length ? `${names.length} workflow${names.length === 1 ? "" : "s"} the enabled plugins declare: ${names.join(", ")}` : "no enabled plugin declares a workflow it could start, so every request answers NO_WORKFLOW"}`);
    return d;
  } catch (e) {
    err(`coordinator: could not listen on :${port} for runs (${(e as Error).message}) — a workflow operation answers UNAVAILABLE`);
    return null;
  }
}

const USAGE = `coordinator.ts takes no arguments — OB1_PASSES names the passes it runs (${PASSES.join(", ")}) — or \`run <${Object.keys(CHILDREN).join("|")}> [args…]\`, one run of that pass's script as its user`;

/**
 * One run of a pass's script, `args` in place of its own, as its user with its
 * settings — launch()'s, as the coordinator starts it; settles with its exit
 * code, 127 when it cannot be started (said). Its HOME goes when it ends.
 */
export async function runOnce(child: Child, args: string[], opts: { env?: Record<string, string | undefined>; onSignal?: (stop: (signal: "SIGTERM" | "SIGINT") => void) => void } = {}): Promise<number> {
  const say = (l: string) => console.error(l);
  const asRoot = process.getuid?.() === 0;
  const l = launch(child, opts.env ?? process.env, args, asRoot, say);
  try {
    let p: ReturnType<typeof Bun.spawn>;
    try {
      p = Bun.spawn(l.cmd, {
        env: l.env,
        ...(l.uid === undefined ? {} : { uid: l.uid, gid: l.uid }),
        stdio: ["inherit", "inherit", "inherit"],
        // Its own process group, as a coordinator's child: a terminal's Ctrl-C is the one signal passed on.
        detached: true,
      });
    } catch (e) {
      say(`coordinator: ${child.name} could not be started${asRoot ? ` as uid ${child.uid}` : ""} (${(e as Error).message})`);
      return 127;
    }
    opts.onSignal?.((signal) => { if (p.exitCode === null && p.signalCode === null) p.kill(signal); });
    return (await p.exited) ?? 1;
  } finally {
    if (l.home) removeHome(l.home, say);
  }
}

if (import.meta.main) {
  // The handlers first: as a container's first process, a stop before them is ignored until the grace runs out.
  const heard: ("SIGTERM" | "SIGINT")[] = [];
  let stop: (signal: "SIGTERM" | "SIGINT") => void = (signal) => void heard.push(signal);
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop(signal));
  // A checkout run's terminal closed: its children, in groups of their own, would not hear the hangup.
  process.on("SIGHUP", () => stop("SIGTERM"));
  // No flags of its own: OB1_PASSES says what it runs. `run <pass> [args…]` hands the rest to that pass's script.
  const line = wrapperLine("coordinator.ts", {}, "run", { note: USAGE });
  if ("handed" in line) {
    const [name, ...rest] = line.handed;
    const child = name !== undefined && Object.hasOwn(CHILDREN, name) ? CHILDREN[name as ChildName] : undefined;
    if (child === undefined) {
      console.error(USAGE);
      process.exit(2);
    }
    // A trigger's mode is the coordinator's own: a one-off of it would wait on a clock nothing runs, beside the coordinator's.
    if (child.every && rest.includes("--trigger")) {
      console.error(`coordinator.ts run ${child.name} takes no --trigger: that is the coordinator's own mode, its clock the coordinator's; a one-off is one pass, without it`);
      process.exit(2);
    }
    process.exit(await runOnce(child, rest, { onSignal: (s) => { stop = s; for (const signal of heard) s(signal); } }));
  }
  const begin = (sql: SQL | null): Promise<number> => {
    const c = coordinate({ sql, asOwnUsers: process.getuid?.() === 0 });
    stop = c.stop;
    for (const signal of heard) c.stop(signal);
    return c.done;
  };
  const url = databaseUrlIfAny();
  if (url === null) {
    console.error("coordinator: no DATABASE_URL it can use, so each pass's heartbeat is left as the pass writes it");
    process.exit(await begin(null));
  }
  const sql = openSql(url, { max: 1 });
  await closeThenExit(sql, async () => {
    return begin(sql);
  });
}

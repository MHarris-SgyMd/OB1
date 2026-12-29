/**
 * operator-key.ts — make a stack's operator key (SMD-5658 PR 1). An operator-kind key is the one an approval for the
 * agent runner counts from (SMD-5000), and no setup step made one: SETUP.md's steps are keygen.ts, an edit of the env
 * file, a recreated api and a psql call. This does them, in order, and undoes what it did when one fails:
 *
 *   1. guards: no key file yet; a name of keygen.ts's alphabet that neither MCP_ACCESS_KEYS nor the registry knows (the
 *      registry reads a known name as a rotation, and set_agent_kind would reclassify it); one MCP_ACCESS_KEYS line,
 *      its value on that line alone, whose entries parse as the servers parse them; and the compose command the stack's
 *      own: its api is there (`ps -q api`), and compose's `--dry-run up -d api`, asked for plain progress, says the api
 *      is running and would recreate or create nothing, so the recreate in step 4 changes the api's keys alone (a
 *      command missing one of the stack's files, a release's overlay say, would put another api in its place). The dry
 *      run reads what that up would touch, the api and what it depends on: a file that changes only other services (the
 *      proxy's /api route) passes, and the up leaves those services as they are;
 *   2. the key: 32 random bytes as hex, keygen.ts's way, written to the key file (0600, made new, never through a link)
 *      and nowhere else, never printed;
 *   3. the env file: a copy (0600) under ~/.local/share/open-brain/backups, then `<name>:write:<sha256>` appended to
 *      MCP_ACCESS_KEYS, written beside the file and renamed over it, its mode kept, unless the file changed since step 1;
 *      compose's `config --quiet` must take it;
 *   4. the api recreated (`up -d api`: the REST core alone reads MCP_ACCESS_KEYS), then GET /v1/whoami with the new key,
 *      asked from inside the api's container (`exec -T api bun -e …`, the key on its standard input, never an argument)
 *      until it answers with the name; so no route to the REST core from the host is needed;
 *   5. the registry: set_agent_kind(<name>, 'operator'), and the kind read back.
 *
 * A failure in steps 2 to 4, or an interrupt (SIGINT, SIGTERM) there, puts the env file back, recreates the api and
 * removes the key file this run made, in this process's own flow: an interrupt is noted, the step it came in ends, and
 * the undo follows, each part of it tried whatever the one before did, and said. The env file is put back only while it
 * still holds this run's edit, and nothing else's. From step 5 the key stands: a classification that isn't read back is
 * said, interrupted or not, with the psql call to make by hand. Each command has a time limit (the up 10 minutes, the
 * rest a minute), held hard (spawnRun), so a hung one fails its step. A whoami that reached the REST core leaves the
 * name registered after an undo, as the core registers a key's name at its first request: the undo says so, and a run
 * again takes another --name. The compose command's children share this process's group, so a terminal's Ctrl-C reaches
 * them too: the step they were in fails, and a second Ctrl-C can end the undo's own up, which then says to run the
 * stack's up again.
 *
 *   bun --no-env-file deploy/operator-key.ts --env-file deploy/.env [--name maintainer] [--key-file PATH] -- <compose command…>
 *   bun deploy/operator-key.ts --self-check
 *
 * The compose command is the stack's own, as its `up` is run, given after `--`: for a stack from SETUP.md,
 * `podman compose -f deploy/compose.yaml` (with `--profile local-models` if it came up with it). It is run with `ps`,
 * `--dry-run up -d api`, `exec -T postgres psql …` for the registry, `config --quiet`, `up -d api`, and `exec -T api` for
 * whoami. The key file is by default ~/.config/open-brain/operator.key, where scripts/agent-runner/approve.ts reads it.
 *
 * --no-env-file: Bun loads a `.env` in the working directory into this process's environment, which the compose
 * command inherits, and compose reads the shell's values over the env file's. Without it the command is refused.
 *
 * Exit 0 with the key made and classified, 1 when a step failed (what was undone said; from step 5, the psql call to
 * make by hand), 130 or 143 when interrupted by SIGINT or SIGTERM (likewise), 2 for a refused argument, start or
 * guard, with nothing changed.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hashKey, parseKeyRecords } from "../server-portable/auth.ts";

const USAGE = "usage: bun --no-env-file deploy/operator-key.ts --env-file PATH [--name NAME] [--key-file PATH] -- <compose command…>\n       bun deploy/operator-key.ts --self-check";
const NAME = /^[A-Za-z0-9_-]+$/;
export const DEFAULT_NAME = "maintainer";
/** The operator key's file when --key-file names none, and where scripts/agent-runner/approve.ts reads it: one definition, both import it. */
export const DEFAULT_KEY_FILE = (home: string): string => join(home, ".config", "open-brain", "operator.key");
/** "1 entry", "2 entries": a count of MCP_ACCESS_KEYS' entries as a message says it. */
export const entries = (n: number): string => `${n} entr${n === 1 ? "y" : "ies"}`;
export const BACKUPS = (home: string): string => join(home, ".local", "share", "open-brain", "backups");
/** How long the recreated api has to answer whoami with the new key. */
export const WHOAMI_WAIT_MS = 120_000;
/** The time limits: the api's up, and every other command. */
export const UP_TIMEOUT_MS = 600_000;
export const RUN_TIMEOUT_MS = 60_000;
const ACCESS_LINE = /^\s*(export\s+)?MCP_ACCESS_KEYS\s*=/;
/**
 * whoami, asked inside the api's container, of the REST core on its own port: the key read from standard input. It
 * prints one line, `{status, name}`, status 0 when the request failed. Bun is the server image's runtime.
 */
export const WHOAMI_SCRIPT = 'const k=(await Bun.stdin.text()).trim();let s=0,n=null;try{const r=await fetch("http://127.0.0.1:"+(process.env.PORT||"8000")+"/v1/whoami",{headers:{"x-brain-key":k},signal:AbortSignal.timeout(5000)});s=r.status;try{n=(await r.json()).name??null}catch{}}catch{}console.log(JSON.stringify({status:s,name:n}))';

/** A command's ending and its output. */
export type Ran = { code: number; stdout: string; stderr: string };
/** Everything operator-key.ts takes from its process, so the self-check runs it whole on stubs. */
export type Io = {
  argv: string[];
  execArgv: string[];
  home: string;
  cwd: string;
  /**
   * Runs a command: `quiet` keeps its output from the terminal (and returns it); `stdin` is written to it, then closed;
   * `env` is laid over this process's environment; past `timeoutMs` it is killed and ends 124.
   */
  run: (cmd: string[], opts: { quiet: boolean; stdin?: string; env?: Record<string, string>; timeoutMs: number }) => Promise<Ran>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /**
   * Calls `noted` with the signal's exit code (130 for SIGINT, 143 for SIGTERM) at each one until the returned function
   * is called; the process is not ended by them meanwhile.
   */
  onInterrupt: (noted: (exitCode: number) => void) => () => void;
  out: (s: string) => void;
  err: (s: string) => void;
};

type Opts = { envFile: string; name: string; keyFile: string | null; compose: string[] };

export function parseArgs(argv: string[]): Opts | { error: string } | "self-check" | "help" {
  const sep = argv.indexOf("--");
  const own = sep < 0 ? argv : argv.slice(0, sep);
  const compose = sep < 0 ? [] : argv.slice(sep + 1);
  if (own.includes("--self-check")) return "self-check";
  if (own.includes("--help")) return "help";
  const o: Partial<Opts> = { name: DEFAULT_NAME, keyFile: null };
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    const v = own[i + 1];
    if (!["--env-file", "--name", "--key-file"].includes(a)) return { error: `unknown argument ${a}` };
    if (v === undefined || v.startsWith("--")) return { error: `${a} takes a value` };
    i++;
    if (a === "--env-file") o.envFile = v;
    else if (a === "--name") o.name = v;
    else o.keyFile = v;
  }
  if (!o.envFile) return { error: "--env-file names the stack's env file, the one its compose command reads" };
  if (!NAME.test(o.name as string)) return { error: "--name must be letters, digits, _ and - (it becomes part of MCP_ACCESS_KEYS' entry)" };
  if (!compose.length) return { error: "give the stack's compose command after --, as its up is run (e.g. -- podman compose -f deploy/compose.yaml)" };
  return { ...o, compose } as Opts;
}

/**
 * The env file's one MCP_ACCESS_KEYS line: its index, the prefix up to the value, the quote around it, the value
 * inside, and a line end's \r.
 */
export type AccessLine = { index: number; prefix: string; quote: string; inner: string; cr: string };

/** The MCP_ACCESS_KEYS line of an env file's lines, or why it can't be edited here. */
export function accessLine(lines: string[]): AccessLine | { error: string } {
  const hits = lines.map((l, i) => (ACCESS_LINE.test(l) ? i : -1)).filter((i) => i >= 0);
  if (hits.length !== 1) return { error: `the env file has ${hits.length} MCP_ACCESS_KEYS lines, not one: add the entry by hand (SETUP.md, "Configure")` };
  const line = lines[hits[0]];
  const cr = line.endsWith("\r") ? "\r" : "";
  const eq = line.indexOf("=");
  const prefix = line.slice(0, eq + 1);
  const value = line.slice(eq + 1, line.length - cr.length).trim();
  const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
  if (q && (value.length < 2 || value.at(-1) !== q)) return { error: "MCP_ACCESS_KEYS' value runs past its line: add the entry by hand (SETUP.md, \"Configure\")" };
  const inner = q ? value.slice(1, -1) : value;
  if (/[\s#]/.test(inner.replace(/,\s+/g, ","))) return { error: "MCP_ACCESS_KEYS' value holds spaces or a comment this doesn't rewrite: add the entry by hand (SETUP.md, \"Configure\")" };
  return { index: hits[0], prefix, quote: q, inner, cr };
}

/** The env file's text with `entry` appended to MCP_ACCESS_KEYS, its quoting and line end kept. */
export function withEntry(text: string, entry: string): string | { error: string } {
  const lines = text.split("\n");
  const at = accessLine(lines);
  if ("error" in at) return at;
  const inner = at.inner.replace(/[,\s]+$/, "");
  lines[at.index] = `${at.prefix}${at.quote}${inner ? `${inner},${entry}` : entry}${at.quote}${at.cr}`;
  return lines.join("\n");
}

/**
 * What compose's `--dry-run up -d api` says, read with plain progress: `changes`, each line saying a container would be
 * recreated or created (the command is not the stack's own), and `apiRunning`, whether a line says the api's container
 * is running, the positive control: output this doesn't read (another progress form, a quiet one, nothing) has none, so
 * it refuses rather than passing. As measured on Docker Compose v5.8.1 (podman compose), 2026-12-22: ` Container
 * <project>-api-1 Running` for the stack's own command, ` Container <project>-postgres-1 Recreate` for another file set.
 */
export function readDryRun(output: string): { changes: string[]; apiRunning: boolean } {
  const lines = output.split("\n").map((l) => l.trim());
  return {
    changes: lines.filter((l) => /\bContainer\s+\S+\s+(Recreated?|Creat(e|ed|ing))\b/.test(l)),
    apiRunning: lines.some((l) => /\bContainer\s+\S*-api-\d+\s+Running\b/.test(l)),
  };
}

/**
 * A command run for main, held to its time limit hard: past `timeoutMs` it is sent SIGTERM, then SIGKILL after
 * `graceMs`, and its output is not waited on past `drainMs` more (a grandchild can hold its pipes open after it ends,
 * as `podman compose` runs docker-compose under it); either way it ends 124. Both pipes are read at once, so a child
 * filling one while the other is read can't stall.
 */
export async function spawnRun(cmd: string[], opts: { quiet: boolean; stdin?: string; env?: Record<string, string>; timeoutMs: number }, limits: { graceMs: number; drainMs: number } = { graceMs: 5_000, drainMs: 10_000 }): Promise<Ran> {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(cmd, { stdin: opts.stdin !== undefined ? "pipe" : "ignore", stdout: opts.quiet ? "pipe" : "inherit", stderr: opts.quiet ? "pipe" : "inherit", env: { ...process.env, ...opts.env } });
  } catch (e) {
    // A command that can't be started (not on PATH, not executable) ends 127, as a shell says it: a step's failure,
    // and at the guards a refusal with nothing changed, never a throw.
    return { code: 127, stdout: "", stderr: `${cmd[0]} could not be started (${(e as NodeJS.ErrnoException).code ?? "an error"})` };
  }
  let timedOut = false;
  let kill: ReturnType<typeof setTimeout> | undefined;
  let drain: ReturnType<typeof setTimeout> | undefined;
  const drained = new Promise<"drained">((done) => {
    drain = setTimeout(() => done("drained"), opts.timeoutMs + limits.graceMs + limits.drainMs);
  });
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill("SIGTERM");
    kill = setTimeout(() => p.kill("SIGKILL"), limits.graceMs);
  }, opts.timeoutMs);
  try {
    if (opts.stdin !== undefined && p.stdin && typeof p.stdin !== "number") {
      p.stdin.write(opts.stdin);
      await p.stdin.end();
    }
    const reads = opts.quiet ? Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text()]) : Promise.resolve(["", ""]);
    const got = await Promise.race([Promise.all([reads, p.exited]), drained]);
    if (got === "drained") return { code: 124, stdout: "", stderr: "" };
    const [[stdout, stderr], code] = got;
    return { code: timedOut ? 124 : code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    clearTimeout(kill);
    clearTimeout(drain);
  }
}

/** Runs the steps; see the header. */
export async function main(io: Io): Promise<number> {
  const refuse = (m: string): number => {
    io.err(`operator-key: ${m}`);
    return 2;
  };
  const parsed = parseArgs(io.argv);
  if (parsed === "self-check") return selfCheck();
  if (parsed === "help") {
    io.out(USAGE);
    return 0;
  }
  if ("error" in parsed) {
    io.err(`operator-key: ${parsed.error}`);
    io.err(USAGE);
    return 2;
  }
  if (!io.execArgv.includes("--no-env-file")) return refuse("start Bun with --no-env-file: a .env it loads here reaches the compose command, and compose reads the shell's values over the env file's");
  const { name, compose } = parsed;
  const envFile = resolve(io.cwd, parsed.envFile);
  const keyFile = parsed.keyFile ? resolve(io.cwd, parsed.keyFile) : DEFAULT_KEY_FILE(io.home);
  const psql = (sql: string) => io.run([...compose, "exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "openbrain", "-XAt", "-v", "ON_ERROR_STOP=1", "-c", sql], { quiet: true, timeoutMs: RUN_TIMEOUT_MS });
  /** How many agents the registry holds under the name: the guard's read, and the undo's after a whoami. */
  const agentsNamed = () => psql(`SELECT count(*) FROM ob1_agents WHERE label = '${name}'`);

  // 1. Guards: nothing is changed until they pass.
  io.out("== 1  guards");
  if (existsSync(keyFile) || isLink(keyFile)) return refuse(`${keyFile} exists already: this makes a new key and never overwrites one`);
  let real: string;
  let text: string;
  try {
    real = realpathSync(envFile);
    if (!statSync(real).isFile()) return refuse(`${envFile} is not a file`);
    text = readFileSync(real, "utf8");
  } catch {
    return refuse(`${envFile} can't be read`);
  }
  const at = accessLine(text.split("\n"));
  if ("error" in at) return refuse(at.error);
  const records = parseKeyRecords(at.inner);
  if (records.problems.length) return refuse(`MCP_ACCESS_KEYS has ${entries(records.problems.length)} the servers refuse: fix the file first (the entries are not printed)`);
  if (records.keys.some((k) => k.name === name)) return refuse(`MCP_ACCESS_KEYS already lists ${name}: choose another --name`);
  const api = await io.run([...compose, "ps", "-q", "api"], { quiet: true, timeoutMs: RUN_TIMEOUT_MS });
  if (api.code !== 0 || !api.stdout.trim()) return refuse(`the compose command finds no api container (ps exited ${api.code}): is the stack up, and is the command its own?`);
  // Plain progress and no colour, whatever the caller's environment sets: the form readDryRun reads.
  const dry = await io.run([...compose, "--dry-run", "up", "-d", "api"], { quiet: true, env: { COMPOSE_PROGRESS: "plain", COMPOSE_ANSI: "never" }, timeoutMs: RUN_TIMEOUT_MS });
  if (dry.code !== 0) return refuse(`compose's --dry-run up -d api exited ${dry.code} (its words are not printed, since they can quote the env file's values): the command may be wrong, or its compose may have no --dry-run (Docker Compose has it from 2.17)`);
  const read = readDryRun(`${dry.stdout}\n${dry.stderr}`);
  if (read.changes.length) return refuse(`the compose command is not the stack's own as it runs now: an up of the api would ${read.changes.join("; ")}. Give the command the stack was brought up with (its files, profiles and project), or bring the stack up to date first`);
  if (!read.apiRunning) return refuse("compose's dry run of up -d api said nothing this reads as the api running (a --progress in the command, or a compose whose output differs): give the command without --progress, as the stack's up is run");
  const known = await agentsNamed();
  if (known.code !== 0) return refuse(`the registry could not be read through the compose command (psql exited ${known.code}): is the stack up, and is the command its own?`);
  if (known.stdout.trim() !== "0") return refuse(`the registry already has an agent named ${name} (a known name reads as a rotation): choose another --name`);
  io.out(`no key file, no entry and no agent named ${name}; MCP_ACCESS_KEYS has ${entries(records.keys.length)}; the compose command's up would change nothing as the stack stands`);

  // From here an interrupt is noted, never obeyed mid-step: the flow below ends the step and undoes.
  let interrupted = 0;
  const offInterrupt = io.onInterrupt((exitCode) => {
    if (!interrupted) io.err("operator-key: interrupted: ending this step, then undoing what was done");
    interrupted ||= exitCode;
  });
  let keyMade = false;
  let envChanged = false;
  /** Whether whoami was asked with the key: the REST core registers a key's name at its first request (resolve). */
  let whoamiAsked = false;
  const backups = BACKUPS(io.home);
  const stamp = io.now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const copy = join(backups, `${basename(real)}-pre-operator-key-${stamp}`);
  /** The env file as this run wrote it: the undo puts the copy back only over this, never over another hand's edit. */
  let written: string | null = null;
  /** Puts back what steps 2 to 4 changed, each part tried whatever the one before did, and says what it could not. */
  const undo = async (): Promise<void> => {
    if (envChanged) {
      let restored = false;
      try {
        if (readFileSync(real, "utf8") !== written) {
          io.err(`operator-key: ${envFile} was changed by another hand since this run's edit, so it was NOT put back: remove the ${name} entry from MCP_ACCESS_KEYS by hand (the file before this run is ${copy}), then run the stack's up`);
        } else {
          replaceFile(real, readFileSync(copy, "utf8"));
          restored = true;
          io.err(`operator-key: ${envFile} put back from ${copy}`);
        }
      } catch (e) {
        io.err(`operator-key: ${envFile} was NOT put back (${(e as Error).message}): copy ${copy} over it by hand, then run the stack's up`);
      }
      if (restored) {
        const up = await io.run([...compose, "up", "-d", "api"], { quiet: false, timeoutMs: UP_TIMEOUT_MS });
        io.err(up.code === 0 ? "operator-key: the api recreated on the file put back" : `operator-key: the api's recreate after the restore exited ${up.code}: run the stack's up again`);
      }
    }
    // Only the file this run made: another run's, made between the guard and this run's open, is that run's.
    if (keyMade) {
      try {
        rmSync(keyFile, { force: true });
        io.err(`operator-key: ${keyFile} removed; the key was never usable`);
      } catch (e) {
        io.err(`operator-key: ${keyFile} could not be removed (${(e as Error).message}): delete it by hand`);
      }
    }
    // A whoami that reached the REST core with the key registered its name (an agent row, no kind), which the
    // registry keeps: a run again under the name is then refused at the guard. Said, so the next run takes another.
    if (whoamiAsked) {
      const row = await agentsNamed();
      if (row.code !== 0) io.err(`operator-key: whether the registry now holds an agent named ${name} could not be read: if it does, run this again with another --name`);
      else if (row.stdout.trim() !== "0") io.err(`operator-key: the registry now holds an agent named ${name}, made by whoami's request; its key is gone with the file, but the name stays taken: run this again with another --name`);
    }
  };
  const failed = async (m: string): Promise<number> => {
    io.err(`operator-key: ${interrupted ? `interrupted${m ? `; ${m}` : ""}` : m}`);
    await undo();
    offInterrupt();
    return interrupted || 1;
  };

  try {
    // 2. The key.
    io.out("== 2  the key");
    const key = randomBytes(32).toString("hex");
    const entry = `${name}:write:${hashKey(key)}`;
    const edited = withEntry(text, entry);
    if (typeof edited !== "string") return await failed(edited.error);
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    const fd = openSync(keyFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    keyMade = true;
    try {
      writeSync(fd, `${key}\n`);
    } finally {
      closeSync(fd);
    }
    chmodSync(keyFile, 0o600);
    io.out(`written to ${keyFile} (0600); its value is not shown`);
    if (interrupted) return await failed("");

    // 3. The env file.
    io.out("== 3  the env file");
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    chmodSync(backups, 0o700);
    copyFileSync(real, copy, constants.COPYFILE_EXCL);
    chmodSync(copy, 0o600);
    if (readFileSync(real, "utf8") !== text) return await failed(`${envFile} changed since it was read: run this again`);
    replaceFile(real, edited);
    written = edited;
    envChanged = true;
    io.out(`MCP_ACCESS_KEYS: ${entries(records.keys.length)} -> ${entries(records.keys.length + 1)}; the file before is ${copy} (0600)`);
    const cfg = await io.run([...compose, "config", "--quiet"], { quiet: true, timeoutMs: RUN_TIMEOUT_MS });
    if (interrupted) return await failed("");
    if (cfg.code !== 0) return await failed(`compose refuses the edited env file (exit ${cfg.code}; its words are not printed, since they can quote the file's values: \`${compose.join(" ")} config --quiet\` prints them)`);

    // 4. The api, and whoami from inside it.
    io.out("== 4  the api");
    const up = await io.run([...compose, "up", "-d", "api"], { quiet: false, timeoutMs: UP_TIMEOUT_MS });
    if (interrupted) return await failed("");
    if (up.code !== 0) return await failed(`the api's recreate exited ${up.code}`);
    const deadline = io.now().getTime() + WHOAMI_WAIT_MS;
    let last = "no answer";
    let took = false;
    while (io.now().getTime() < deadline) {
      whoamiAsked = true;
      const r = await io.run([...compose, "exec", "-T", "api", "bun", "-e", WHOAMI_SCRIPT], { quiet: true, stdin: `${key}\n`, timeoutMs: RUN_TIMEOUT_MS });
      if (interrupted) return await failed("");
      if (r.code !== 0) last = `the api's container answered no exec (exit ${r.code})`;
      else {
        let j: { status?: unknown; name?: unknown } | null = null;
        try {
          j = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "");
        } catch {
          last = "whoami's answer was not read";
        }
        if (j && j.status === 200 && j.name === name) {
          took = true;
          break;
        }
        if (j) last = j.status === 200 ? "HTTP 200 naming another key" : j.status === 0 ? "the REST core did not answer" : `HTTP ${j.status}`;
      }
      await io.sleep(2_000);
    }
    if (!took) return await failed(`whoami did not take the new key within ${WHOAMI_WAIT_MS / 1000} s (last: ${last}): does the compose command read ${envFile}?`);
    io.out(`whoami: ${name}`);
  } catch (e) {
    return await failed(`a step failed: ${(e as Error).message}`);
  }

  // 5. The registry: from here the key stands. The handler stays, so an interrupt here is said too.
  io.out("== 5  the registry");
  // What landed decides, not whether a signal came: a classification read back operator is done, interrupted or not.
  const kind = await psql(`SELECT set_agent_kind('${name}', 'operator')->>'ok'`);
  const kindRead = kind.code === 0 ? await psql(`SELECT kind FROM ob1_agents WHERE label = '${name}'`) : null;
  offInterrupt();
  if (kind.code !== 0 || kind.stdout.trim() !== "true" || kindRead?.stdout.trim() !== "operator") {
    io.err(`operator-key: ${interrupted ? "interrupted: " : ""}the key stands, but its classification as operator was not read back. Run: ${compose.join(" ")} exec -T postgres psql -U postgres -d openbrain -c "SELECT set_agent_kind('${name}', 'operator')"`);
    return interrupted || 1;
  }
  io.out(`${name}: kind operator`);
  io.out(`done. Approve with: bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/approve.ts <ticket>${parsed.keyFile ? ` --key-file ${keyFile}` : ""}`);
  return 0;
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Writes `text` beside `file`, in a temp file made new and never through a link, and renames it over, the file's mode
 * kept, so a crash leaves the old file or the new; the temp file is removed when the rename fails.
 */
function replaceFile(file: string, text: string): void {
  const mode = statSync(file).mode & 0o777;
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The self-check: the whole of main on a stub compose command (recording each call), a stub whoami and temp files.
// ---------------------------------------------------------------------------------------------------------------------

async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = async (check: () => unknown, what: string): Promise<void> => {
    let pass = false;
    let note = "";
    try {
      pass = Boolean(await check());
    } catch (e) {
      note = ` (it threw: ${String((e as Error)?.message ?? e).slice(0, 160)})`;
    }
    if (pass) passed++;
    else failed++;
    console.log(`  ${pass ? "✓" : "✗"} ${what}${note}`);
  };
  console.log("operator-key.ts self-check (SMD-5658 PR 1)");
  const root = mkdtempSync(join(tmpdir(), "operator key "));
  const OTHER = `laptop:write:${"a".repeat(64)}`;
  const ENV = `POSTGRES_PASSWORD=pw\nMCP_ACCESS_KEYS="${OTHER},mcp-forwarder:forward:${"b".repeat(64)}"\nOTHER=1\n`;

  // The pure parts.
  await ok(() => "error" in (parseArgs(["--name", "x"]) as object) && "error" in (parseArgs(["--env-file", "e"]) as object) && "error" in (parseArgs(["--env-file", "e", "--name", "a b", "--", "c"]) as object) && "error" in (parseArgs(["--env-file", "e", "--url", "http://x", "--", "c"]) as object), "no env file, no compose command, a name outside keygen.ts's alphabet and an unknown argument are refused");
  await ok(() => {
    const p = parseArgs(["--env-file", "e", "--", "podman", "compose", "--env-file", "e", "-f", "x"]);
    return typeof p === "object" && !("error" in p) && p.name === DEFAULT_NAME && p.compose.join(" ") === "podman compose --env-file e -f x";
  }, "the compose command is every argument after --, its own --env-file included; the name defaults");
  await ok(() => withEntry(ENV, "n:write:c") === ENV.replace(`${"b".repeat(64)}"`, `${"b".repeat(64)},n:write:c"`), "an entry is appended inside the quotes, the other lines kept");
  await ok(() => withEntry("MCP_ACCESS_KEYS=a:read:x,\n", "n:write:c") === "MCP_ACCESS_KEYS=a:read:x,n:write:c\n" && withEntry("export MCP_ACCESS_KEYS=''\n", "n:write:c") === "export MCP_ACCESS_KEYS='n:write:c'\n" && withEntry('MCP_ACCESS_KEYS="a:read:x, "\n', "n:write:c") === 'MCP_ACCESS_KEYS="a:read:x,n:write:c"\n', "unquoted with a trailing comma, an empty quoted export, and a trailing comma and space each take the entry once");
  await ok(() => withEntry("A=1\r\nMCP_ACCESS_KEYS=a:read:x\r\nB=2\r\n", "n:write:c") === "A=1\r\nMCP_ACCESS_KEYS=a:read:x,n:write:c\r\nB=2\r\n", "a file with CRLF line ends keeps the edited line's \\r");
  await ok(() => "error" in (withEntry("A=1\n", "e") as object) && "error" in (withEntry("MCP_ACCESS_KEYS=a\nMCP_ACCESS_KEYS=b\n", "e") as object) && "error" in (withEntry('MCP_ACCESS_KEYS="a,\nb"\n', "e") as object) && "error" in (withEntry("MCP_ACCESS_KEYS=a # me\n", "e") as object), "no line, two lines, a value across lines and a comment are refused, to be added by hand");
  {
    const own = readDryRun(" Container ob1-5658-api-1 Running \n Container ob1-5658-postgres-1 Running \n Container ob1-5658-migrate-1 Started ");
    const other = readDryRun(" Container ob1-5658-api-1 Running \n Container ob1-5658-postgres-1 Recreate \n Container ob1-5658-postgres-1 Recreated ");
    await ok(() => own.apiRunning && own.changes.length === 0 && other.apiRunning && other.changes.length === 2, "compose's dry run as measured on podman's compose, 2026-12-22: the stack's own command reads as the api running and no change; another file set as a recreate");
    await ok(() => ["DRY-RUN MODE -  Container x-postgres-1  Recreate", "Container x-api-1   Creating", "Container x-api-1 Created", " Container x-api-1 Create "].every((l) => readDryRun(`Container x-api-1 Running\n${l}`).changes.length === 1), "a recreate or a create reads as a change whatever the spacing or a prefix, in each of its words");
    await ok(() => !readDryRun("").apiRunning && !readDryRun('{"id":"Container x-api-1","status":"Recreate"}').apiRunning && !readDryRun(" Container x-mcp-1 Running ").apiRunning && !readDryRun(" Container x-api-1 Recreate ").apiRunning, "nothing, a json progress line, another service running, or the api recreated is no positive control: such output refuses");
  }

  type Signal = "up" | "whoami" | "config" | "classify";
  type World = {
    known?: string; psqlCode?: number; configCode?: number; upCodes?: number[]; ps?: string; dryRun?: { code: number; out: string };
    whoami?: (stdin: string, env: string) => { status: number; name: string | null } | "exec-fails"; kindOk?: string; kindRead?: string;
    signalAt?: Signal; signalCode?: number; knownAfter?: string; loseBackup?: boolean; editDuringGuards?: string; keyFileDuringGuards?: string; editAfterWrite?: string;
  };
  let n = 0;
  const sandbox = () => {
    const dir = join(root, `run ${++n}`);
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const envFile = join(dir, ".env");
    writeFileSync(envFile, ENV, { mode: 0o640 });
    chmodSync(envFile, 0o640);
    return { dir, home, envFile, keyFile: DEFAULT_KEY_FILE(home) };
  };
  /** The stub whoami: 200 naming the entry's name only when the key on stdin hashes to an entry the env file lists now. */
  const listedWhoami = (stdin: string, env: string) => (env.includes(`maintainer:write:${hashKey(stdin.trim())}`) ? { status: 200, name: "maintainer" } : { status: 401, name: null });
  const run = async (s: ReturnType<typeof sandbox>, world: World, argv?: string[], over: Partial<Io> = {}) => {
    const calls: string[][] = [];
    const stdins: string[] = [];
    const envs: (Record<string, string> | undefined)[] = [];
    const out: string[] = [];
    const err: string[] = [];
    let ups = 0;
    let countCalls = 0;
    let noted: ((exitCode: number) => void) | null = null;
    let t = Date.parse("2026-12-22T12:00:00Z");
    const signal = (at: Signal) => { if (world.signalAt === at && noted) noted(world.signalCode ?? 130); };
    const io: Io = {
      argv: argv ?? ["--env-file", s.envFile, "--", "stub-compose", "-p", "x"],
      execArgv: ["--no-env-file"], home: s.home, cwd: s.dir,
      run: async (cmd, opts) => {
        calls.push(cmd);
        if (opts.stdin !== undefined) stdins.push(opts.stdin);
        envs.push(opts.env);
        const rest = cmd.slice(3).join(" ");
        const ran = (code: number, stdout = ""): Ran => ({ code, stdout, stderr: "" });
        if (rest === "ps -q api") return ran(0, world.ps ?? "abc123\n");
        if (rest === "--dry-run up -d api") {
          if (world.editDuringGuards) writeFileSync(s.envFile, world.editDuringGuards);
          if (world.keyFileDuringGuards) {
            mkdirSync(dirname(s.keyFile), { recursive: true });
            writeFileSync(s.keyFile, world.keyFileDuringGuards, { mode: 0o600 });
          }
          return { code: world.dryRun?.code ?? 0, stdout: "", stderr: world.dryRun?.out ?? " Container x-api-1 Running \n Container x-postgres-1 Running \n" };
        }
        if (rest.startsWith("exec -T postgres psql")) {
          const sql = cmd.at(-1) as string;
          if (sql.startsWith("SELECT count(*)")) return ran(world.psqlCode ?? 0, `${countCalls++ === 0 ? world.known ?? "0" : world.knownAfter ?? "0"}\n`);
          if (sql.startsWith("SELECT set_agent_kind")) {
            signal("classify");
            return ran(0, `${world.kindOk ?? "true"}\n`);
          }
          if (sql.startsWith("SELECT kind")) return ran(0, `${world.kindRead ?? "operator"}\n`);
          return ran(3);
        }
        if (rest === "config --quiet") {
          if (world.loseBackup) rmSync(BACKUPS(s.home), { recursive: true, force: true });
          if (world.editAfterWrite) writeFileSync(s.envFile, `${readFileSync(s.envFile, "utf8")}${world.editAfterWrite}`);
          signal("config");
          return ran(world.configCode ?? 0);
        }
        if (rest === "up -d api") {
          const code = world.upCodes?.[ups++] ?? 0;
          if (ups === 1) signal("up");
          return ran(code);
        }
        if (rest === `exec -T api bun -e ${WHOAMI_SCRIPT}`) {
          signal("whoami");
          const w = (world.whoami ?? listedWhoami)(opts.stdin ?? "", readFileSync(s.envFile, "utf8"));
          return w === "exec-fails" ? ran(1) : ran(0, `${JSON.stringify(w)}\n`);
        }
        return ran(9);
      },
      sleep: async (ms) => { t += ms; },
      now: () => new Date(t),
      onInterrupt: (f) => { noted = f; return () => { noted = null; }; },
      out: (x) => out.push(x), err: (x) => err.push(x), ...over,
    };
    const code = await main(io);
    const all = [...out, ...err].join("\n");
    const keyText = existsSync(s.keyFile) ? readFileSync(s.keyFile, "utf8").trim() : null;
    return { code, calls, stdins, envs, out, err, all, keyText, env: readFileSync(s.envFile, "utf8") };
  };
  const backupsOf = (s: ReturnType<typeof sandbox>) => (existsSync(BACKUPS(s.home)) ? readdirSync(BACKUPS(s.home)) : []);
  const upsOf = (r: { calls: string[][] }) => r.calls.filter((c) => c.slice(3).join(" ") === "up -d api").length;
  const label = (c: string[]) => (c.slice(3, 5).join(" ") === "exec -T" ? (c[5] === "api" ? "whoami" : `psql ${/^SELECT (count|set_agent_kind|kind)/.exec(String(c.at(-1)))?.[1]}`) : c.slice(3).join(" "));

  // The whole path.
  {
    const s = sandbox();
    const r = await run(s, {});
    const key = r.keyText ?? "";
    const entry = `maintainer:write:${hashKey(key)}`;
    await ok(() => r.code === 0 && /^[0-9a-f]{64}$/.test(key) && (statSync(s.keyFile).mode & 0o777) === 0o600 && (statSync(dirname(s.keyFile)).mode & 0o777) === 0o700, "made: the key file holds 64 hex (0600, in a 0700 directory)");
    await ok(() => r.env === ENV.replace(`${"b".repeat(64)}"`, `${"b".repeat(64)},${entry}"`) && (statSync(s.envFile).mode & 0o777) === 0o640, "the env file gains the one entry, the key's sha256 under its name, its mode kept");
    const b = backupsOf(s);
    await ok(() => b.length === 1 && b[0].startsWith(".env-pre-operator-key-20261222T120000Z") && readFileSync(join(BACKUPS(s.home), b[0]), "utf8") === ENV && (statSync(join(BACKUPS(s.home), b[0])).mode & 0o777) === 0o600 && (statSync(BACKUPS(s.home)).mode & 0o777) === 0o700, "the file before is kept, 0600, in a 0700 backups directory");
    const order = r.calls.map(label);
    await ok(() => JSON.stringify(order) === JSON.stringify(["ps -q api", "--dry-run up -d api", "psql count", "config --quiet", "up -d api", "whoami", "psql set_agent_kind", "psql kind"]), `the order: the api there, the dry run, the registry guard, config, up, whoami, classify, read back (${order.join(" → ")})`);
    await ok(() => r.calls.every((c) => c[0] === "stub-compose" && c[1] === "-p" && c[2] === "x"), "every command is the given compose command's");
    await ok(() => r.stdins.length === 1 && r.stdins[0] === `${key}\n`, "whoami is handed the new key on its standard input, and the stub answered only because the env file lists its hash");
    await ok(() => r.envs[1]?.COMPOSE_PROGRESS === "plain" && r.envs[1]?.COMPOSE_ANSI === "never" && r.calls[1].slice(3).join(" ") === "--dry-run up -d api", "the dry run is asked for plain progress and no colour, whatever the caller's environment sets");
    await ok(() => !r.all.includes(key) && !r.calls.some((c) => c.join(" ").includes(key)), "the key is in no command's arguments and nothing printed");
    const again = await run(s, {});
    await ok(() => again.code === 2 && again.err.join(" ").includes("exists already") && again.calls.length === 0, "run again: refused at the key file, nothing asked");
  }
  {
    // The env file's mode is set on the file renamed over it, not left to the umask.
    const s = sandbox();
    const before = process.umask(0o077);
    let r;
    try {
      r = await run(s, {});
    } finally {
      process.umask(before);
    }
    await ok(() => r.code === 0 && (statSync(s.envFile).mode & 0o777) === 0o640, "under a umask of 077 the edited env file keeps its 0640");
  }

  {
    const s = sandbox();
    writeFileSync(s.envFile, `MCP_ACCESS_KEYS=${OTHER}\n`);
    const one = await run(s, {});
    await ok(() => one.code === 0 && one.out.some((l) => l.includes("MCP_ACCESS_KEYS has 1 entry;")) && one.out.some((l) => l.includes("MCP_ACCESS_KEYS: 1 entry -> 2 entries;")) && entries(0) === "0 entries" && entries(3) === "3 entries", "a list of one entry is said as 1 entry, and the count after as 2 entries");
  }

  // Guards: refused with nothing changed.
  {
    const s = sandbox();
    const noFlag = await run(s, {}, undefined, { execArgv: [] });
    await ok(() => noFlag.code === 2 && noFlag.calls.length === 0 && noFlag.err.join(" ").includes("--no-env-file"), "without --no-env-file: refused before anything");
    const listed = await run(s, {}, ["--env-file", s.envFile, "--name", "laptop", "--", "stub-compose", "-p", "x"]);
    const knownAgent = await run(s, { known: "1" });
    const down = await run(s, { psqlCode: 1 });
    await ok(() => listed.code === 2 && listed.err.join(" ").includes("already lists laptop") && knownAgent.code === 2 && knownAgent.err.join(" ").includes("registry already has") && down.code === 2 && down.err.join(" ").includes("stack up"), "a name MCP_ACCESS_KEYS lists, one the registry knows, and a registry that can't be read are refused");
    const noApi = await run(s, { ps: "" });
    const notOwn = await run(s, { dryRun: { code: 0, out: " Container x-api-1 Running \n Container x-postgres-1 Recreate \n Container x-postgres-1 Recreated \n" } });
    const noDry = await run(s, { dryRun: { code: 1, out: "unknown flag: --dry-run" } });
    const quiet = await run(s, { dryRun: { code: 0, out: "" } });
    await ok(() => noApi.code === 2 && noApi.err.join(" ").includes("no api container") && notOwn.code === 2 && notOwn.err.join(" ").includes("Container x-postgres-1 Recreate") && noDry.code === 2 && noDry.err.join(" ").includes("2.17") && !noDry.all.includes("unknown flag") && quiet.code === 2 && quiet.err.join(" ").includes("--progress"), "no api container, a compose command whose up would recreate a container, a compose with no --dry-run, and a dry run that says nothing it reads are refused (compose's words not printed)");
    writeFileSync(s.envFile, `MCP_ACCESS_KEYS=laptop:write:nothex\n`);
    const broken = await run(s, {});
    await ok(() => broken.code === 2 && broken.err.join(" ").includes("servers refuse") && !broken.all.includes("nothex"), "entries the servers refuse are refused, not printed");
    writeFileSync(s.envFile, ENV);
    symlinkSync(join(s.dir, "absent"), join(s.dir, "dangling"));
    const dangling = await run(s, {}, ["--env-file", s.envFile, "--key-file", join(s.dir, "dangling"), "--", "stub-compose", "-p", "x"]);
    await ok(() => dangling.code === 2 && dangling.err.join(" ").includes("exists already"), "a key file path that is a dangling link is refused, never written through");
    await ok(() => [noFlag, listed, knownAgent, down, noApi, notOwn, noDry, quiet, broken, dangling].every((r) => r.keyText === null && !r.calls.some((c) => c.includes("config") || (c.includes("up") && !c.includes("--dry-run")))) && readFileSync(s.envFile, "utf8") === ENV && backupsOf(s).length === 0, "every refusal leaves no key file, the env file as it was, no backup, and no config or up run");
  }

  // Failures and interrupts in steps 2 to 4 undo what was done.
  for (const [what, world, wantCode, wantUps] of [
    ["compose refusing the edited file", { configCode: 1 }, 1, 1],
    ["the api's recreate failing", { upCodes: [1, 0] }, 1, 2],
    ["whoami never taking the key", { whoami: () => ({ status: 401, name: null }) }, 1, 2],
    ["whoami naming another key", { whoami: () => ({ status: 200, name: "laptop" }) }, 1, 2],
    ["the api's container answering no exec", { whoami: () => "exec-fails" as const }, 1, 2],
    ["an interrupt during config", { signalAt: "config" as const }, 130, 1],
    ["an interrupt during the up, the up ending 130", { signalAt: "up" as const, upCodes: [130, 0] }, 130, 2],
    ["an interrupt during whoami, while whoami takes the key", { signalAt: "whoami" as const }, 130, 2],
    ["a SIGTERM during whoami", { signalAt: "whoami" as const, signalCode: 143 }, 143, 2],
  ] as [string, World, number, number][]) {
    const s = sandbox();
    const r = await run(s, world);
    const ups = upsOf(r);
    await ok(() => r.code === wantCode && r.keyText === null && r.env === ENV && backupsOf(s).length === 1 && ups === wantUps && !r.calls.some((c) => String(c.at(-1)).includes("set_agent_kind")) && r.err.some((l) => l.includes("removed")), `${what}: exit ${wantCode}, the env file put back, the api recreated after it, the key file removed, nothing classified (exit ${r.code}, ${ups} up(s))`);
  }
  {
    const s = sandbox();
    const r = await run(s, { loseBackup: true, configCode: 1 });
    const ups = upsOf(r);
    await ok(() => r.code === 1 && r.err.some((l) => l.includes("NOT put back") && l.includes("by hand")) && ups === 0 && r.keyText === null, "a restore that fails (the backup gone) is said, with what to do by hand, and the undo goes on: the key file removed, and no recreate on a file still holding the entry");
  }
  {
    const s = sandbox();
    const r = await run(s, { editDuringGuards: `${ENV}LATER=1\n` });
    await ok(() => r.code === 1 && r.err.some((l) => l.includes("changed since it was read")) && r.env === `${ENV}LATER=1\n` && r.keyText === null && !r.calls.some((c) => c.slice(3).join(" ") === "config --quiet"), "an env file edited by another hand after the guards read it is not overwritten: the key file removed, nothing else run");
  }

  {
    const s = sandbox();
    const r = await run(s, { keyFileDuringGuards: "another run's key\n" });
    await ok(() => r.code === 1 && r.keyText === "another run's key" && r.env === ENV && !r.err.some((l) => l.includes("removed")), "a key file another run made after the guard: this run fails at its open and leaves that file alone");
  }
  {
    const s = sandbox();
    const r = await run(s, { configCode: 1, editAfterWrite: "LATER=1\n" });
    const ups = upsOf(r);
    await ok(() => r.code === 1 && r.env.endsWith("LATER=1\n") && r.env.includes("maintainer:write:") && r.err.some((l) => l.includes("changed by another hand")) && ups === 0 && r.keyText === null, "an env file edited by another hand after this run's edit is not overwritten by the undo: said, with the entry to remove, and no recreate");
  }

  {
    const s = sandbox();
    const r = await run(s, { signalAt: "whoami", knownAfter: "1" });
    const before = await run(sandbox(), { configCode: 1, knownAfter: "1" });
    await ok(() => r.code === 130 && r.err.some((l) => l.includes("registry now holds an agent named maintainer")) && before.code === 1 && !before.calls.some((c, i) => i > 2 && String(c.at(-1)).startsWith("SELECT count(*)")), "an undo after whoami reached the core says the registry now holds the name and to take another; one before whoami asks nothing of the registry");
  }

  // Step 5: the key stands.
  {
    const s = sandbox();
    const r = await run(s, { kindRead: "agent" });
    await ok(() => r.code === 1 && r.keyText !== null && r.env !== ENV && r.err.join(" ").includes("set_agent_kind('maintainer', 'operator')"), "a classification that doesn't read back operator: the key stands, and the psql call to make is said");
    const s2 = sandbox();
    const i = await run(s2, { signalAt: "classify" });
    await ok(() => i.code === 0 && i.keyText !== null && i.out.some((l) => l.includes("kind operator")), "an interrupt during a classification that lands and reads back operator: done, exit 0, since what landed decides");
    const s3 = sandbox();
    const j = await run(s3, { signalAt: "classify", kindOk: "false" });
    await ok(() => j.code === 130 && j.keyText !== null && j.err.join(" ").includes("interrupted: the key stands") && j.err.join(" ").includes("set_agent_kind('maintainer', 'operator')"), "an interrupt during a classification that doesn't land: the key stands, and the interrupt and the psql call to make are said, exit 130");
  }

  // spawnRun's limit, on real processes: a child that ignores SIGTERM is killed after the grace; a grandchild holding the
  // pipes is not waited on past the drain.
  {
    const t0 = Date.now();
    // A shell busy in itself, no grandchild: only the SIGKILL after the grace ends it inside the drain's bound.
    const deaf = await spawnRun(["/bin/sh", "-c", "trap '' TERM; while :; do :; done"], { quiet: true, timeoutMs: 300 }, { graceMs: 300, drainMs: 5_000 });
    const t1 = Date.now();
    const held = await spawnRun(["/bin/sh", "-c", "sleep 4 & wait"], { quiet: true, timeoutMs: 300 }, { graceMs: 200, drainMs: 500 });
    const t2 = Date.now();
    const missing = await spawnRun(["/nonexistent/ob1-no-such-compose", "ps"], { quiet: true, timeoutMs: 5_000 });
    const quick = await spawnRun(["/bin/sh", "-c", "read x; echo got $x; echo err >&2; exit 3"], { quiet: true, stdin: "it\n", env: { OB1_X: "1" }, timeoutMs: 5_000 });
    await ok(() => deaf.code === 124 && t1 - t0 < 2_500 && held.code === 124 && t2 - t1 < 3_000 && quick.code === 3 && quick.stdout === "got it\n" && quick.stderr === "err\n" && missing.code === 127 && missing.stderr.includes("could not be started"), `spawnRun holds its limit hard: a child deaf to SIGTERM killed (${t1 - t0} ms), a grandchild's pipes not waited on (${t2 - t1} ms), both 124; a child within it keeps its code, stdin and both pipes; one that can't be started ends 127`);
  }

  // The real process: the file as `bun` runs it, a stub compose on PATH.
  {
    const s = sandbox();
    const bin = join(s.dir, "bin");
    mkdirSync(bin);
    const log = join(s.dir, "calls.log");
    const stdinLog = join(s.dir, "stdin.log");
    writeFileSync(join(bin, "stub-compose"), [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${log}"`,
      'for last; do :; done',
      'case "$*" in',
      "  *' ps -q api') echo abc123 ;;",
      "  *' --dry-run up -d api') echo ' Container x-api-1 Running' >&2 ;;",
      `  *' exec -T api bun -e '*) cat > "${stdinLog}"; echo '{"status":200,"name":"maintainer"}' ;;`,
      "esac",
      'case "$last" in',
      "  'SELECT count(*)'*) echo 0 ;;",
      "  'SELECT set_agent_kind'*) echo true ;;",
      "  'SELECT kind'*) echo operator ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "operator-key.ts"), "--env-file", s.envFile, "--", "stub-compose", "-p", "proj"], {
      cwd: s.dir, env: { PATH: `${bin}:${process.env.PATH}`, HOME: s.home }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    const key = existsSync(s.keyFile) ? readFileSync(s.keyFile, "utf8").trim() : "";
    const calls = readFileSync(log, "utf8");
    await ok(() => code === 0 && /^[0-9a-f]{64}$/.test(key) && readFileSync(s.envFile, "utf8").includes(`maintainer:write:${hashKey(key)}`) && !`${stdout}${stderr}`.includes(key) && !calls.includes(key), `the real process with a stub compose: made, the entry written, the key never printed nor in an argument (exit ${code}${code ? `: ${stderr.trim().slice(0, 200)}` : ""})`);
    await ok(() => readFileSync(stdinLog, "utf8") === `${key}\n`, "the real process hands whoami the key on the exec's standard input");
    await ok(() => calls.includes("-p proj up -d api") && calls.includes("-p proj --dry-run up -d api") && calls.includes("-p proj exec -T postgres psql -U postgres -d openbrain"), "the stub compose was handed the stack's arguments before each of its own");
  }
  {
    // The real process with a compose command that can't be started: refused at the guards, exit 2, nothing changed.
    const s = sandbox();
    const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "operator-key.ts"), "--env-file", s.envFile, "--", "/nonexistent/ob1-no-such-compose", "-p", "proj"], {
      cwd: s.dir, env: { PATH: process.env.PATH ?? "", HOME: s.home }, stdout: "pipe", stderr: "pipe",
    });
    const [, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    await ok(() => code === 2 && stderr.includes("no api container") && stderr.includes("127") && !existsSync(s.keyFile) && readFileSync(s.envFile, "utf8") === ENV, `the real process with a compose command that can't be started: refused at the guards, exit 2, nothing changed (exit ${code})`);
  }
  {
    // A real SIGTERM to the real process during step 4's up: the handler maps it to 143, and the flow undoes.
    const s = sandbox();
    const bin = join(s.dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "stub-compose"), [
      "#!/bin/sh",
      'for last; do :; done',
      'case "$*" in',
      "  *' ps -q api') echo abc123 ;;",
      "  *' --dry-run up -d api') echo ' Container x-api-1 Running' >&2 ;;",
      "  *' up -d api') sleep 1 ;;",
      "esac",
      'case "$last" in',
      "  'SELECT count(*)'*) echo 0 ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    const outFile = join(s.dir, "out.log");
    const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "operator-key.ts"), "--env-file", s.envFile, "--", "stub-compose", "-p", "proj"], {
      cwd: s.dir, env: { PATH: `${bin}:${process.env.PATH}`, HOME: s.home }, stdout: Bun.file(outFile), stderr: "pipe",
    });
    for (let i = 0; i < 200 && !(existsSync(outFile) && readFileSync(outFile, "utf8").includes("== 4")); i++) await Bun.sleep(25);
    p.kill("SIGTERM");
    const [stderr, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    await ok(() => code === 143 && !existsSync(s.keyFile) && readFileSync(s.envFile, "utf8") === ENV && stderr.includes("interrupted") && stderr.includes("put back"), `a real SIGTERM during the up: exit 143, the env file put back, the key file removed (exit ${code})`);
  }

  rmSync(root, { recursive: true, force: true });
  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  process.exit(
    await main({
      argv: process.argv.slice(2),
      execArgv: process.execArgv,
      home: homedir(),
      cwd: process.cwd(),
      run: (cmd, opts) => spawnRun(cmd, opts),
      sleep: (ms) => Bun.sleep(ms),
      now: () => new Date(),
      onInterrupt: (noted) => {
        const int = () => noted(130);
        const term = () => noted(143);
        process.on("SIGINT", int);
        process.on("SIGTERM", term);
        return () => {
          process.off("SIGINT", int);
          process.off("SIGTERM", term);
        };
      },
      out: (s) => console.log(s),
      err: (s) => console.error(s),
    }),
  );
}

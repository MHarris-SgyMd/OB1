/**
 * operator-key.ts — make a stack's operator key (SMD-5658 PR 1). An operator-kind key is the one an approval for the
 * agent runner counts from (SMD-5000), and no setup step made one: SETUP.md's steps are keygen.ts, an edit of the env
 * file, a recreated api and a psql call. This does them, in order, and undoes what it did when one fails:
 *
 *   1. guards: no key file yet; a name of keygen.ts's alphabet that neither MCP_ACCESS_KEYS nor the registry knows (the
 *      registry reads a known name as a rotation, and set_agent_kind would reclassify it); one MCP_ACCESS_KEYS line on
 *      one line, whose entries parse as the servers parse them;
 *   2. the key: 32 random bytes as hex, keygen.ts's way, written to the key file (0600, made new, never through a link)
 *      and nowhere else, never printed;
 *   3. the env file: a copy (0600) under ~/.local/share/open-brain/backups, then `<name>:write:<sha256>` appended to
 *      MCP_ACCESS_KEYS, written beside the file and renamed over it, its mode kept; compose's `config --quiet` must take it;
 *   4. the api recreated (`up -d api`: the REST core alone reads MCP_ACCESS_KEYS), then GET /v1/whoami with the new key
 *      until it answers with the name;
 *   5. the registry: set_agent_kind(<name>, 'operator'), and the kind read back.
 *
 * A failure in steps 3 and 4, or an interrupt there, puts the env file back, recreates the api and removes the key
 * file. From step 5 the key stands: a failed classification is said with the psql call to make by hand.
 *
 *   bun --no-env-file deploy/operator-key.ts --env-file deploy/.env [--name maintainer] [--key-file PATH] [--url BASE] -- <compose command…>
 *   bun deploy/operator-key.ts --self-check
 *
 * The compose command is the stack's own, as its `up` is run, given after `--`: for a stack from SETUP.md,
 * `podman compose --env-file deploy/.env -f deploy/compose.yaml -f deploy/compose.api-public.yaml`. It is run with
 * `exec -T postgres psql …` for the registry, `config --quiet`, and `up -d api`. --url is the stack's REST core as the
 * host reaches it (by default http://127.0.0.1:8000/api, the proxy's /api route from compose.api-public.yaml). The
 * key file is by default ~/.config/open-brain/operator.key, where scripts/agent-runner/approve.ts reads it.
 *
 * --no-env-file: Bun loads a `.env` in the working directory into this process's environment, which the compose
 * command inherits, and compose reads the shell's values over the env file's. Without it the command is refused.
 *
 * Exit 0 with the key made and classified, 1 when a step failed (what was undone said), 2 for a refused argument,
 * start or guard, with nothing changed.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hashKey, parseKeyRecords } from "../server-portable/auth.ts";

const USAGE = "usage: bun --no-env-file deploy/operator-key.ts --env-file PATH [--name NAME] [--key-file PATH] [--url BASE] -- <compose command…>\n       bun deploy/operator-key.ts --self-check";
const NAME = /^[A-Za-z0-9_-]+$/;
export const DEFAULT_NAME = "maintainer";
export const DEFAULT_URL = "http://127.0.0.1:8000/api";
export const DEFAULT_KEY_FILE = (home: string): string => join(home, ".config", "open-brain", "operator.key");
export const BACKUPS = (home: string): string => join(home, ".local", "share", "open-brain", "backups");
/** How long the recreated api has to answer whoami with the new key. */
export const WHOAMI_WAIT_MS = 120_000;
const ACCESS_LINE = /^\s*(export\s+)?MCP_ACCESS_KEYS\s*=/;

/** A command's ending and its standard output. */
export type Ran = { code: number; stdout: string };
/** Everything operator-key.ts takes from its process, so the self-check runs it whole on stubs. */
export type Io = {
  argv: string[];
  execArgv: string[];
  home: string;
  cwd: string;
  /** Runs a command: `quiet` keeps its output from the terminal (and returns stdout); otherwise it is the operator's to see. */
  run: (cmd: string[], quiet: boolean) => Promise<Ran>;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** Registers what an interrupt undoes; returns its removal. */
  onInterrupt: (undo: () => Promise<void>) => () => void;
  out: (s: string) => void;
  err: (s: string) => void;
};

type Opts = { envFile: string; name: string; keyFile: string | null; url: string; compose: string[] };

export function parseArgs(argv: string[]): Opts | { error: string } | "self-check" | "help" {
  const sep = argv.indexOf("--");
  const own = sep < 0 ? argv : argv.slice(0, sep);
  const compose = sep < 0 ? [] : argv.slice(sep + 1);
  if (own.includes("--self-check")) return "self-check";
  if (own.includes("--help")) return "help";
  const o: Partial<Opts> = { name: DEFAULT_NAME, url: DEFAULT_URL, keyFile: null };
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    const v = own[i + 1];
    if (!["--env-file", "--name", "--key-file", "--url"].includes(a)) return { error: `unknown argument ${a}` };
    if (v === undefined || v.startsWith("--")) return { error: `${a} takes a value` };
    i++;
    if (a === "--env-file") o.envFile = v;
    else if (a === "--name") o.name = v;
    else if (a === "--key-file") o.keyFile = v;
    else o.url = v;
  }
  if (!o.envFile) return { error: "--env-file names the stack's env file, the one its compose command reads" };
  if (!NAME.test(o.name as string)) return { error: "--name must be letters, digits, _ and - (it becomes part of MCP_ACCESS_KEYS' entry)" };
  if (!/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(o.url as string)) return { error: "--url must be the REST core's http(s) address" };
  if (!compose.length) return { error: "give the stack's compose command after --, as its up is run (e.g. -- podman compose --env-file deploy/.env -f deploy/compose.yaml -f deploy/compose.api-public.yaml)" };
  return { ...o, compose } as Opts;
}

/** The env file's one MCP_ACCESS_KEYS line: its index, the prefix up to the value, the quote around it and the value inside. */
export type AccessLine = { index: number; prefix: string; quote: string; inner: string };

/** The MCP_ACCESS_KEYS line of an env file's lines, or why it can't be edited here. */
export function accessLine(lines: string[]): AccessLine | { error: string } {
  const hits = lines.map((l, i) => (ACCESS_LINE.test(l) ? i : -1)).filter((i) => i >= 0);
  if (hits.length !== 1) return { error: `the env file has ${hits.length} MCP_ACCESS_KEYS lines, not one: add the entry by hand (SETUP.md, "Configure")` };
  const line = lines[hits[0]];
  const eq = line.indexOf("=");
  const prefix = line.slice(0, eq + 1);
  const value = line.slice(eq + 1).trim();
  const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
  if (q && (value.length < 2 || value.at(-1) !== q)) return { error: "MCP_ACCESS_KEYS' value runs past its line: add the entry by hand (SETUP.md, \"Configure\")" };
  const inner = q ? value.slice(1, -1) : value;
  if (/[\s#]/.test(inner.replace(/,\s+/g, ","))) return { error: "MCP_ACCESS_KEYS' value holds spaces or a comment this doesn't rewrite: add the entry by hand (SETUP.md, \"Configure\")" };
  return { index: hits[0], prefix, quote: q, inner };
}

/** The env file's text with `entry` appended to MCP_ACCESS_KEYS, its quoting kept. */
export function withEntry(text: string, entry: string): string | { error: string } {
  const lines = text.split("\n");
  const at = accessLine(lines);
  if ("error" in at) return at;
  const inner = at.inner.replace(/,+$/, "");
  lines[at.index] = `${at.prefix}${at.quote}${inner ? `${inner},${entry}` : entry}${at.quote}`;
  return lines.join("\n");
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
  if ("error" in parsed) return refuse(`${parsed.error}\n${USAGE}`);
  if (!io.execArgv.includes("--no-env-file")) return refuse("start Bun with --no-env-file: a .env it loads here reaches the compose command, and compose reads the shell's values over the env file's");
  const { name, compose } = parsed;
  const envFile = resolve(io.cwd, parsed.envFile);
  const keyFile = parsed.keyFile ? resolve(io.cwd, parsed.keyFile) : DEFAULT_KEY_FILE(io.home);
  const base = parsed.url.replace(/\/+$/, "");
  const psql = (sql: string) => io.run([...compose, "exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "openbrain", "-XAt", "-v", "ON_ERROR_STOP=1", "-c", sql], true);

  // 1. Guards.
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
  if (records.problems.length) return refuse(`MCP_ACCESS_KEYS has ${records.problems.length} entr${records.problems.length === 1 ? "y" : "ies"} the servers refuse: fix the file first (the entries are not printed)`);
  if (records.keys.some((k) => k.name === name)) return refuse(`MCP_ACCESS_KEYS already lists ${name}: choose another --name`);
  const known = await psql(`SELECT count(*) FROM ob1_agents WHERE label = '${name}'`);
  if (known.code !== 0) return refuse(`the registry could not be read through the compose command (psql exited ${known.code}): is the stack up, and is the command its own?`);
  if (known.stdout.trim() !== "0") return refuse(`the registry already has an agent named ${name} (a known name reads as a rotation): choose another --name`);
  io.out(`no key file, no entry and no agent named ${name}; MCP_ACCESS_KEYS has ${records.keys.length} entries`);

  // 2. The key.
  io.out("== 2  the key");
  const key = randomBytes(32).toString("hex");
  const entry = `${name}:write:${hashKey(key)}`;
  const edited = withEntry(text, entry);
  if (typeof edited !== "string") return refuse(edited.error);
  try {
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    const fd = openSync(keyFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, `${key}\n`);
    } finally {
      closeSync(fd);
    }
    chmodSync(keyFile, 0o600);
  } catch (e) {
    return refuse(`${keyFile} could not be written (${(e as NodeJS.ErrnoException).code ?? "an error"})`);
  }
  io.out(`written to ${keyFile} (0600); its value is not shown`);

  // 3 and 4: undone on a failure or an interrupt.
  const backups = BACKUPS(io.home);
  const stamp = io.now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const copy = join(backups, `${basename(real)}-pre-operator-key-${stamp}`);
  let envChanged = false;
  let undone = false;
  const undo = async (): Promise<void> => {
    if (undone) return;
    undone = true;
    if (envChanged) {
      io.err(`operator-key: putting ${envFile} back from ${copy} and recreating the api`);
      replaceFile(real, readFileSync(copy, "utf8"));
      const up = await io.run([...compose, "up", "-d", "api"], false);
      if (up.code !== 0) io.err(`operator-key: the api's recreate after the restore exited ${up.code}: run the stack's up again`);
    }
    rmSync(keyFile, { force: true });
    io.err(`operator-key: ${keyFile} removed; the key was never usable`);
  };
  const offInterrupt = io.onInterrupt(undo);
  const failed = async (m: string): Promise<number> => {
    io.err(`operator-key: ${m}`);
    await undo();
    offInterrupt();
    return 1;
  };
  try {
    io.out("== 3  the env file");
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    chmodSync(backups, 0o700);
    copyFileSync(real, copy, constants.COPYFILE_EXCL);
    chmodSync(copy, 0o600);
    replaceFile(real, edited);
    envChanged = true;
    io.out(`MCP_ACCESS_KEYS: ${records.keys.length} entries -> ${records.keys.length + 1}; the file before is ${copy} (0600)`);
    const cfg = await io.run([...compose, "config", "--quiet"], true);
    if (cfg.code !== 0) return await failed(`compose refuses the edited env file (exit ${cfg.code}; its words are not printed, since they can quote the file's values: \`${compose.join(" ")} config --quiet\` prints them)`);

    io.out("== 4  the api");
    const up = await io.run([...compose, "up", "-d", "api"], false);
    if (up.code !== 0) return await failed(`the api's recreate exited ${up.code}`);
    const deadline = io.now().getTime() + WHOAMI_WAIT_MS;
    let last = "no answer";
    let who: Record<string, unknown> | null = null;
    while (io.now().getTime() < deadline) {
      try {
        const res = await io.fetch(`${base}/v1/whoami`, { headers: { "x-brain-key": key, Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5_000) });
        const body = await res.text();
        last = `HTTP ${res.status}`;
        if (res.status === 200) {
          const j = JSON.parse(body);
          if (j && typeof j === "object" && j.name === name) {
            who = j;
            break;
          }
          last = "HTTP 200 naming another key";
        }
      } catch (e) {
        last = (e as Error).name === "TimeoutError" ? "no answer in 5 s" : "no connection";
      }
      await io.sleep(2_000);
    }
    if (!who) return await failed(`${base}/v1/whoami did not take the new key within ${WHOAMI_WAIT_MS / 1000} s (last: ${last}): is --url this stack's REST core, and does the compose command read ${envFile}?`);
    io.out(`whoami: ${name}, scope ${who.scope}`);
  } catch (e) {
    return await failed(`a step failed: ${(e as Error).message}`);
  }
  offInterrupt();

  // 5. The registry: from here the key stands.
  io.out("== 5  the registry");
  const kind = await psql(`SELECT set_agent_kind('${name}', 'operator')->>'ok'`);
  const read = kind.code === 0 ? await psql(`SELECT kind FROM ob1_agents WHERE label = '${name}'`) : null;
  if (kind.code !== 0 || kind.stdout.trim() !== "true" || read?.stdout.trim() !== "operator") {
    io.err(`operator-key: the key stands, but it was not classified operator. Run: ${compose.join(" ")} exec -T postgres psql -U postgres -d openbrain -c "SELECT set_agent_kind('${name}', 'operator')"`);
    return 1;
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

/** Writes `text` beside `file` and renames it over, the file's mode kept, so a crash leaves the old file or the new. */
function replaceFile(file: string, text: string): void {
  const mode = statSync(file).mode & 0o777;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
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
  await ok(() => "error" in (parseArgs(["--name", "x"]) as object) && "error" in (parseArgs(["--env-file", "e"]) as object) && "error" in (parseArgs(["--env-file", "e", "--name", "a b", "--", "c"]) as object) && "error" in (parseArgs(["--env-file", "e", "--url", "ftp://x", "--", "c"]) as object), "no env file, no compose command, a name outside keygen.ts's alphabet and a non-http url are refused");
  await ok(() => {
    const p = parseArgs(["--env-file", "e", "--", "podman", "compose", "--env-file", "e", "-f", "x"]);
    return typeof p === "object" && !("error" in p) && p.name === DEFAULT_NAME && p.url === DEFAULT_URL && p.compose.join(" ") === "podman compose --env-file e -f x";
  }, "the compose command is every argument after --, its own --env-file included; the name and url default");
  await ok(() => withEntry(ENV, "n:write:c") === ENV.replace(`${"b".repeat(64)}"`, `${"b".repeat(64)},n:write:c"`), "an entry is appended inside the quotes, the other lines kept");
  await ok(() => withEntry("MCP_ACCESS_KEYS=a:read:x,\n", "n:write:c") === "MCP_ACCESS_KEYS=a:read:x,n:write:c\n" && withEntry("export MCP_ACCESS_KEYS=''\n", "n:write:c") === "export MCP_ACCESS_KEYS='n:write:c'\n", "unquoted with a trailing comma, and an empty quoted export, each take the entry once");
  await ok(() => "error" in (withEntry("A=1\n", "e") as object) && "error" in (withEntry("MCP_ACCESS_KEYS=a\nMCP_ACCESS_KEYS=b\n", "e") as object) && "error" in (withEntry('MCP_ACCESS_KEYS="a,\nb"\n', "e") as object) && "error" in (withEntry("MCP_ACCESS_KEYS=a # me\n", "e") as object), "no line, two lines, a value across lines and a comment are refused, to be added by hand");

  type World = { known?: string; psqlCode?: number; configCode?: number; upCodes?: number[]; whoami?: (key: string) => { status: number; body: unknown }; kindOk?: string; kindRead?: string; interruptAt?: "up" };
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
  const run = async (s: ReturnType<typeof sandbox>, world: World, argv?: string[], over: Partial<Io> = {}) => {
    const calls: string[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    let ups = 0;
    let undoOnInterrupt: (() => Promise<void>) | null = null;
    let t = Date.parse("2026-12-22T12:00:00Z");
    const io: Io = {
      argv: argv ?? ["--env-file", s.envFile, "--url", "http://127.0.0.1:8010/api/", "--", "stub-compose", "-p", "x"],
      execArgv: ["--no-env-file"], home: s.home, cwd: s.dir,
      run: async (cmd) => {
        calls.push(cmd);
        const rest = cmd.slice(3).join(" ");
        if (rest.startsWith("exec -T postgres psql")) {
          const sql = cmd.at(-1) as string;
          if (sql.startsWith("SELECT count(*)")) return { code: world.psqlCode ?? 0, stdout: `${world.known ?? "0"}\n` };
          if (sql.startsWith("SELECT set_agent_kind")) return { code: 0, stdout: `${world.kindOk ?? "true"}\n` };
          if (sql.startsWith("SELECT kind")) return { code: 0, stdout: `${world.kindRead ?? "operator"}\n` };
          return { code: 3, stdout: "" };
        }
        if (rest === "config --quiet") return { code: world.configCode ?? 0, stdout: "" };
        if (rest === "up -d api") {
          const code = world.upCodes?.[ups++] ?? 0;
          if (world.interruptAt === "up" && ups === 1 && undoOnInterrupt) await undoOnInterrupt();
          return { code, stdout: "" };
        }
        return { code: 9, stdout: "" };
      },
      fetch: async (url, init) => {
        const key = (init?.headers as Record<string, string>)["x-brain-key"];
        calls.push(["fetch", url]);
        const w = world.whoami?.(key) ?? { status: 200, body: { name: "maintainer", scope: "write" } };
        return new Response(JSON.stringify(w.body), { status: w.status });
      },
      sleep: async (ms) => { t += ms; },
      now: () => new Date(t),
      onInterrupt: (u) => { undoOnInterrupt = u; return () => { undoOnInterrupt = null; }; },
      out: (x) => out.push(x), err: (x) => err.push(x), ...over,
    };
    const code = await main(io);
    const all = [...out, ...err].join("\n");
    const keyText = existsSync(s.keyFile) ? readFileSync(s.keyFile, "utf8").trim() : null;
    return { code, calls, out, err, all, keyText, env: readFileSync(s.envFile, "utf8") };
  };
  const backupsOf = (s: ReturnType<typeof sandbox>) => (existsSync(BACKUPS(s.home)) ? readdirSync(BACKUPS(s.home)) : []);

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
    const order = r.calls.map((c) => (c[0] === "fetch" ? "whoami" : c.slice(3, 5).join(" ") === "exec -T" ? `psql ${/^SELECT (count|set_agent_kind|kind)/.exec(String(c.at(-1)))?.[1]}` : c.slice(3).join(" ")));
    await ok(() => JSON.stringify(order) === JSON.stringify(["psql count", "config --quiet", "up -d api", "whoami", "psql set_agent_kind", "psql kind"]), `the order: registry guard, config, up, whoami, classify, read back (${order.join(" → ")})`);
    await ok(() => r.calls.filter((c) => c[0] !== "fetch").every((c) => c[0] === "stub-compose" && c[1] === "-p" && c[2] === "x"), "every command is the given compose command's");
    await ok(() => r.calls.some((c) => c[0] === "fetch" && c[1] === "http://127.0.0.1:8010/api/v1/whoami"), "whoami is asked at --url, its trailing slash dropped");
    await ok(() => !r.all.includes(key) && !r.calls.some((c) => c.join(" ").includes(key)), "the key is in no command's arguments and nothing printed");
    const again = await run(s, {});
    await ok(() => again.code === 2 && again.err.join(" ").includes("exists already") && again.calls.length === 0, "run again: refused at the key file, nothing asked");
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
    writeFileSync(s.envFile, `MCP_ACCESS_KEYS=laptop:write:nothex\n`);
    const broken = await run(s, {});
    await ok(() => broken.code === 2 && broken.err.join(" ").includes("servers refuse") && !broken.all.includes("nothex"), "entries the servers refuse are refused, not printed");
    writeFileSync(s.envFile, ENV);
    symlinkSync(join(s.dir, "absent"), join(s.dir, "dangling"));
    const dangling = await run(s, {}, ["--env-file", s.envFile, "--key-file", join(s.dir, "dangling"), "--", "stub-compose", "-p", "x"]);
    await ok(() => dangling.code === 2 && dangling.err.join(" ").includes("exists already"), "a key file path that is a dangling link is refused, never written through");
    await ok(() => [noFlag, listed, knownAgent, down, broken, dangling].every((r) => r.keyText === null) && readFileSync(s.envFile, "utf8") === ENV && backupsOf(s).length === 0, "every refusal leaves no key file, the env file as it was, and no backup");
  }

  // Failures in steps 3 and 4 undo what was done.
  for (const [label, world] of [
    ["compose refusing the edited file", { configCode: 1 }],
    ["the api's recreate failing", { upCodes: [1, 0] }],
    ["whoami never taking the key", { whoami: () => ({ status: 401, body: { code: "UNAUTHORIZED" } }) }],
    ["whoami naming another key", { whoami: () => ({ status: 200, body: { name: "laptop", scope: "write" } }) }],
    ["an interrupt during the up", { interruptAt: "up" as const, upCodes: [1, 0] }],
  ] as [string, World][]) {
    const s = sandbox();
    const r = await run(s, world);
    const ups = r.calls.filter((c) => c.slice(3).join(" ") === "up -d api").length;
    const wantUps = world.configCode ? 1 : 2;
    await ok(() => r.code === 1 && r.keyText === null && r.env === ENV && backupsOf(s).length === 1 && ups === wantUps && !r.calls.some((c) => String(c.at(-1)).includes("set_agent_kind")), `${label}: the env file put back, the api recreated after it, the key file removed, nothing classified`);
  }

  // Step 5: the key stands.
  {
    const s = sandbox();
    const r = await run(s, { kindRead: "agent" });
    await ok(() => r.code === 1 && r.keyText !== null && r.env !== ENV && r.err.join(" ").includes("set_agent_kind('maintainer', 'operator')"), "a classification that doesn't read back operator: the key stands, and the psql call to make is said");
  }

  // The real process: the file as `bun` runs it, a stub compose on PATH and a whoami on loopback.
  {
    const s = sandbox();
    const bin = join(s.dir, "bin");
    mkdirSync(bin);
    const log = join(s.dir, "calls.log");
    writeFileSync(join(bin, "stub-compose"), [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${log}"`,
      'for last; do :; done',
      'case "$last" in',
      "  'SELECT count(*)'*) echo 0 ;;",
      "  'SELECT set_agent_kind'*) echo true ;;",
      "  'SELECT kind'*) echo operator ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(JSON.stringify({ name: "maintainer", scope: "write", seen: req.headers.get("x-brain-key")?.length ?? 0 })) });
    try {
      const p = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "operator-key.ts"), "--env-file", s.envFile, "--url", `http://127.0.0.1:${server.port}/api`, "--", "stub-compose", "-p", "proj"], {
        cwd: s.dir, env: { PATH: `${bin}:${process.env.PATH}`, HOME: s.home }, stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      const code = await p.exited;
      const key = existsSync(s.keyFile) ? readFileSync(s.keyFile, "utf8").trim() : "";
      const calls = readFileSync(log, "utf8");
      await ok(() => code === 0 && /^[0-9a-f]{64}$/.test(key) && readFileSync(s.envFile, "utf8").includes(`maintainer:write:${hashKey(key)}`) && !`${stdout}${stderr}`.includes(key), `the real process with a stub compose: made, the entry written, the key never printed (exit ${code}${code ? `: ${stderr.trim().slice(0, 200)}` : ""})`);
      await ok(() => calls.includes("-p proj up -d api") && calls.includes("-p proj config --quiet") && calls.includes("-p proj exec -T postgres psql -U postgres -d openbrain"), "the stub compose was handed the stack's arguments before each of its own");
    } finally {
      server.stop(true);
    }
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
      run: async (cmd, quiet) => {
        const p = Bun.spawn(cmd, { stdin: "ignore", stdout: quiet ? "pipe" : "inherit", stderr: quiet ? "pipe" : "inherit" });
        const stdout = quiet ? await new Response(p.stdout as ReadableStream).text() : "";
        if (quiet) await new Response(p.stderr as ReadableStream).text();
        return { code: await p.exited, stdout };
      },
      fetch: (url, init) => fetch(url, init),
      sleep: (ms) => Bun.sleep(ms),
      now: () => new Date(),
      onInterrupt: (undo) => {
        const handler = () => {
          void undo().finally(() => process.exit(130));
        };
        process.on("SIGINT", handler);
        process.on("SIGTERM", handler);
        return () => {
          process.off("SIGINT", handler);
          process.off("SIGTERM", handler);
        };
      },
      out: (s) => console.log(s),
      err: (s) => console.error(s),
    }),
  );
}

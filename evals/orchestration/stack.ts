/**
 * stack.ts — the throwaway brain each candidate runs beside (SMD-1863).
 *
 * One compose project per candidate: deploy/compose.yaml as it ships (the
 * reference deployment, built from this checkout) plus the candidate's overlay
 * from this directory, under the project name `ob1-orch-<tool>` so its volumes,
 * network and containers are its own and `--down` removes all of them. Nothing
 * here touches a running dogfood stack: another project name, another port.
 * n8n's services are the base file's own under `--profile orchestration`
 * (SMD-2210), with the `--with` overlays setLayout names.
 *
 * The secrets live in evals/orchestration/.env (gitignored — `.env` at any
 * depth), written once by `ensureEnv`: the database passwords, the candidate's
 * encryption key, and two brain keys minted the way keygen.ts mints them —
 * `orch-capture` (capture scope: the ingestion workflow's, can add, cannot
 * read) and `orch-read` (read scope: the retrieval tool's). Only their hashes
 * reach MCP_ACCESS_KEYS. Beside them, the MCP server's own forward-scope key,
 * `orch-mcp-forwarder`, its raw value in OB1_FORWARDER_KEY, which compose
 * requires since SMD-2287 PR 5b (the stack's `mcp` service holds it). The
 * profile's keys sit there under deploy/.env's names (profileKeys, and the
 * profile's own --init). LINEAR_API_KEY is not copied into it: the driver
 * reads it from the usual search path (db/env.ts) and each adapter hands it
 * to its tool's credential store; compose never sees it.
 *
 * compose and docker run with an ALLOWLISTED environment, never the driver's
 * whole one. loadEnv() fills process.env from deploy/.env and <repo>/.env —
 * the dogfood stack's POSTGRES_PASSWORD, MCP_ACCESS_KEYS and SERVER_PORT among
 * them — and compose ranks a shell variable above --env-file, so inheriting it
 * would hand the throwaway brain the dogfood's port and keys (review pass 1).
 * A knob for a run (ORCH_AP_PIECES_SYNC_MODE) goes in orchestration/.env.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hashKey } from "../../server-portable/auth.ts";
import { parseEnv } from "../../db/env.ts";
import { setEnvValue as setEnvFileValue, setEnvValues } from "../../deploy/orchestration/provision.ts";

export const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
export const ENV_FILE = join(HERE, ".env");

type Keys = { capture: string; read: string; forward: string };

/** The MCP server's forward-scope record, as keygen.ts --scope forward prints it. */
export const FORWARDER_NAME = "orch-mcp-forwarder";
const forwardRecord = (key: string) => `${FORWARDER_NAME}:forward:${hashKey(key)}`;

/** What docker and compose need from the caller's environment to reach the engine — and nothing else. */
const PASS_THROUGH = [
  "PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TERM", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK",
  "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_BUILDKIT", "CONTAINER_HOST", "CONTAINER_CONNECTION",
  "XDG_CONFIG_HOME", "SSL_CERT_FILE",
  // Where podman finds its machine, for scripts/podman-forwarding.ts (SMD-2929):
  // without them it reads another provider's directory and finds no machine.
  "CONTAINERS_MACHINE_PROVIDER", "CONTAINERS_CONF", "CONTAINERS_CONF_OVERRIDE", "XDG_DATA_HOME",
  // A build behind a proxy (the brain's images run bun install), and the
  // commit the server image stamps itself with (deploy/compose.yaml's build arg).
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "OB1_GIT_SHA",
];

/**
 * The POC's .env: created on first use, reused after, so a second `--up`
 * meets the database its first one initialised. Returns the parsed values.
 */
export function ensureEnv(file = ENV_FILE): Record<string, string> {
  const hex = (n: number) => randomBytes(n).toString("hex");
  if (existsSync(file)) {
    // It holds the kit's keys and passwords: owner-only, whatever an older run or a hand left it at.
    // A file this user cannot chmod (another owner, a read-only mount) is warned about, not fatal.
    try { chmodSync(file, 0o600); } catch (e) { console.error(`warning: could not make ${file} owner-only: ${e instanceof Error ? e.message : String(e)}`); }
    const env = parseEnv(readFileSync(file, "utf8"));
    // A value a later candidate needs is appended, never a rewrite: the
    // database passwords are the ones the volume was initialised with.
    const later: Record<string, () => string> = { ORCH_MCP_KEY: () => hex(32), ORCH_KEY16: () => hex(16), ORCH_JWT_SECRET: () => hex(32), ...profileKeys(env) };
    // No capture key to copy (a hand-edited file): no N8N_BRAIN_CAPTURE_KEY line reading "undefined".
    if (!env.ORCH_BRAIN_CAPTURE_KEY) delete later.N8N_BRAIN_CAPTURE_KEY;
    const missing = Object.keys(later).filter((k) => !env[k]);
    if (missing.length) writeFileSync(file, readFileSync(file, "utf8") + missing.map((k) => `${k}=${later[k]()}\n`).join(""), { mode: 0o600 });
    // A file from before SMD-2287 PR 5b has no forward key (or an empty one):
    // minted once, its record put in the key list in the same write, in place
    // of any forwarder record already there, and on its own if the file holds
    // no key list.
    if (!env.OB1_FORWARDER_KEY) {
      const forward = hex(32);
      const kept = (env.MCP_ACCESS_KEYS ?? "").split(",").map((r) => r.trim()).filter((r) => r && !r.startsWith(`${FORWARDER_NAME}:`));
      setEnvValues(file, { OB1_FORWARDER_KEY: forward, MCP_ACCESS_KEYS: [...kept, forwardRecord(forward)].join(",") });
    }
    return missing.length || !env.OB1_FORWARDER_KEY ? parseEnv(readFileSync(file, "utf8")) : env;
  }
  const keys: Keys = { capture: hex(32), read: hex(32), forward: hex(32) };
  const lines = [
    "# SMD-1863 orchestration POC — throwaway brain + candidate. Generated; gitignored.",
    `POSTGRES_PASSWORD=${hex(16)}`,
    `ORCH_DB_PASSWORD=${hex(16)}`,
    `ORCH_ENCRYPTION_KEY=${hex(24)}`,
    // Activepieces wants exactly 32 hex characters for its encryption key.
    `ORCH_KEY16=${hex(16)}`,
    `ORCH_JWT_SECRET=${hex(32)}`,
    `ORCH_ADMIN_PASSWORD=Orch-${hex(8)}`,
    // The candidate's own MCP endpoint's key — what an AI client presents to it.
    `ORCH_MCP_KEY=${hex(32)}`,
    `MCP_ACCESS_KEYS=orch-capture:capture:${hashKey(keys.capture)},orch-read:read:${hashKey(keys.read)},${forwardRecord(keys.forward)}`,
    `OB1_FORWARDER_KEY=${keys.forward}`,
    `ORCH_BRAIN_CAPTURE_KEY=${keys.capture}`,
    `ORCH_BRAIN_READ_KEY=${keys.read}`,
    // The brain's models: the host's Ollama, declared local to the egress gate.
    "SERVER_PORT=8012",
    "OB1_LLM_BASE_URL=http://host.docker.internal:11434/v1",
    "OB1_LLM_LOCAL=1",
    "OB1_EMBEDDING_MODEL=qwen3-embedding:4b",
    "OB1_EMBEDDING_DIM=1024",
    "OB1_METADATA_MODEL=qwen2.5:7b",
    ...Object.entries(profileKeys({ ORCH_BRAIN_CAPTURE_KEY: keys.capture })).map(([k, f]) => `${k}=${f()}`),
    "",
  ];
  writeFileSync(file, lines.join("\n"), { mode: 0o600 });
  return parseEnv(readFileSync(file, "utf8"));
}

/**
 * The `orchestration` profile's capture key, named as deploy/.env names it
 * (SMD-2210): the kit's `orch-capture`, whose hash is already in
 * MCP_ACCESS_KEYS. The profile's other secrets come from its own `--init`
 * (initSecrets, which the driver runs), so the kit and an operator make them
 * the same way.
 */
function profileKeys(env: Record<string, string>): Record<string, () => string> {
  // A host port of the kit's own: the profile's default, 5678, is where an
  // operator's own n8n listens, and the kit must run beside it (review pass 2).
  return { N8N_BRAIN_CAPTURE_KEY: () => env.ORCH_BRAIN_CAPTURE_KEY, N8N_PORT: () => N8N_KIT_PORT };
}

/** The kit's n8n host port, written into orchestration/.env as N8N_PORT (the profile's knob). */
export const N8N_KIT_PORT = "5680";

/**
 * Set one value in orchestration/.env, replacing its line or appending one —
 * for what the next process (`--verify`) must find: the `--with` overlays an
 * `--up` chose. The profile's provisioning writes n8n's API key here through
 * the same function, written beside the file and renamed over it (review
 * pass 3 of SMD-1863: the file holds the passwords every candidate's volume
 * was made with, and a truncate-then-write cut short would lose them).
 */
export const setEnvValue = (key: string, value: string) => setEnvFileValue(ENV_FILE, key, value);

const project = (tool: string) => `ob1-orch-${tool}`;

/** Per tool, beyond the two -f files: the compose profile its services sit under, and the `--with` overlays in force. */
const layouts: Record<string, { profile?: string; overlays: string[] }> = {};
export function setLayout(tool: string, profile: string | undefined, overlays: string[]): void {
  layouts[tool] = { profile, overlays };
}

/** `docker compose` with this candidate's project, env file, profile and -f files. */
function composeArgs(tool: string): string[] {
  const { profile, overlays } = layouts[tool] ?? { overlays: [] };
  return [
    "compose", "-p", project(tool), "--env-file", ENV_FILE,
    ...(profile ? ["--profile", profile] : []),
    "-f", join(REPO, "deploy", "compose.yaml"),
    "-f", join(HERE, `compose.${tool}.yaml`),
    ...overlays.flatMap((f) => ["-f", join(HERE, f)]),
  ];
}

export type Run = { code: number; out: string; err: string };

export function run(cmd: string[], env: Record<string, string> = {}, input?: string): Run {
  const base = Object.fromEntries(PASS_THROUGH.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k] as string]])));
  const p = Bun.spawnSync(cmd, { env: { ...base, ...env }, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString() };
}

export function compose(tool: string, args: string[], env: Record<string, string> = {}, input?: string): Run {
  return run(["docker", ...composeArgs(tool), ...args], env, input);
}

/**
 * How scripts/podman-forwarding.ts is run around a candidate's `up`, given
 * whether `docker` lists podman's machines (`docker machine list`, the
 * script's own first question) and what `docker version` answered for its
 * server's components. Null where the engine behind `docker` is not
 * podman's: the script reads a podman machine, which under another engine
 * holds none of these networks. A `docker` that lists machines is podman
 * under another name, a link or a shim, and is the podman the script is
 * handed; the docker CLI pointed at a podman machine names its server's
 * engine, and the script takes the `podman` on PATH. deploy/forwarding.sh
 * makes the same choice for the launchers in shell, but for one case: with
 * podman's engine and no `podman` on PATH it runs nothing and says so,
 * where here the script is run and says podman is not installed.
 */
export function forwardingCommand(verb: "before-up" | "after-up", projectName: string, listsMachines: boolean, serverComponents: string): string[] | null {
  const podman = listsMachines ? ["--podman", "docker"] : serverComponents.includes("Podman Engine") ? [] : null;
  if (!podman) return null;
  // after-up's probe, made once its check has passed: a container from the candidate's server image on each
  // outward network of the project, and the brain's published port asked for a byte.
  const after = ["--project", projectName, "--image", `${projectName}-server`, "--reach", PROBE_REACH, "--port", BRAIN_PORT];
  return [process.execPath, "--no-env-file", join(REPO, "scripts", "podman-forwarding.ts"), verb, ...(verb === "after-up" ? after : []), ...podman];
}
/** The host as the kit's brain dials it, and the port the brain is published on: as `ensureEnv` first writes them, and the port as the kit's own health check has it. */
const PROBE_REACH = "host.docker.internal:11434", BRAIN_PORT = "8012";

/**
 * What a status of `after-up` says to a launcher. 3 is the script's own for
 * a network of the stack that forwarded nothing at its check, with no check
 * after the clean passing, and for one that passed its check and failed its
 * probe; anything else that is not 0 is a first check that was not made,
 * bun's own exit 1 for a script it could not run among them.
 */
export const afterUpSays = (code: number): "passed" | "failed" | "not made" => (code === 0 ? "passed" : code === 3 ? "failed" : "not made");

/**
 * scripts/podman-forwarding.ts around this candidate's `up` (SMD-2929,
 * netavark#1497): `before-up`, or `after-up` for the candidate's project. Null
 * where the engine is not podman's, and the script is not run.
 */
export function forwarding(tool: string, verb: "before-up" | "after-up"): Run | null {
  const lists = run(["docker", "machine", "list", "--format", "{{.Name}}"]).code === 0;
  const cmd = forwardingCommand(verb, project(tool), lists, lists ? "" : run(["docker", "version", "--format", "{{range .Server.Components}}{{.Name}}|{{end}}"]).out);
  return cmd && run(cmd);
}

/** One SQL statement on the brain's database, unaligned, tuples only. */
export function brainSql(tool: string, sql: string): string {
  const r = compose(tool, ["exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "openbrain", "-Atc", sql]);
  if (r.code !== 0) throw new Error(`psql failed: ${r.err.trim()}`);
  return r.out.trim();
}

export async function waitFor(what: string, probe: () => Promise<boolean>, timeoutMs = 180_000, everyMs = 2_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await probe().catch(() => false)) return;
    await Bun.sleep(everyMs);
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}`);
}

/** Memory per container of the project — `docker stats`' MemUsage, the cgroup's usage (page cache included), in MiB. */
export function memoryByContainer(tool: string): Record<string, number> {
  const ids = compose(tool, ["ps", "-q"]).out.trim().split("\n").filter(Boolean);
  if (!ids.length) return {};
  const r = run(["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}", ...ids]);
  const out: Record<string, number> = {};
  for (const line of r.out.trim().split("\n").filter(Boolean)) {
    const [name, usage] = line.split("\t");
    out[name] = toMiB(usage.split("/")[0].trim());
  }
  return out;
}

function toMiB(s: string): number {
  const m = /^([\d.]+)\s*([KMGT]?i?B)$/i.exec(s.trim());
  if (!m) return NaN;
  const n = Number(m[1]);
  const unit = m[2].toUpperCase().replace("I", "");
  const f: Record<string, number> = { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024, TB: 1048576 };
  return Math.round(n * (f[unit] ?? NaN) * 10) / 10;
}

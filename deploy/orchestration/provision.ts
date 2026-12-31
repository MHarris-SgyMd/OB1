#!/usr/bin/env bun
/**
 * provision.ts — the `orchestration` profile's one provisioning step (SMD-2210).
 *
 *   bun deploy/orchestration/provision.ts --init     # once, before the first start: the profile's secrets into deploy/.env
 *   podman compose -f deploy/compose.yaml --profile orchestration up -d
 *   bun deploy/orchestration/provision.ts [--env-file deploy/.env] [--rotate] [--url http://127.0.0.1:5678]
 *   bun deploy/orchestration/provision.ts --self-check    # the rules, against a fake n8n (CI)
 *
 * `--init` writes the secrets the profile needs, where the env file has none:
 * N8N_ENCRYPTION_KEY, N8N_OWNER_PASSWORD, its bcrypt hash
 * N8N_OWNER_PASSWORD_HASH, N8N_MCP_KEY, N8N_WEBHOOK_KEY, OB1_RUNNER_KEY (the import runner's) and
 * OB1_RUNNER_DB_PASSWORD (its database role's, SMD-2289). It never replaces
 * a value, except a hash that no longer matches the password. n8n sets its
 * owner from the environment at every start (N8N_INSTANCE_OWNER_MANAGED_BY_ENV).
 * So the owner exists from the first boot, and nobody who reaches the port
 * before provisioning runs can claim it.
 *
 * A provisioning run is an upsert, run from a checkout against n8n's loopback
 * port after the profile is up, and again after any change to deploy/.env's
 * orchestration keys or to a template.
 *
 * The one step outside n8n's public API is the key. The public API cannot
 * mint its own key, so a run signs in as the owner and mints one through the
 * internal endpoints the editor uses (`/rest/login`, `/rest/api-keys`). The
 * key carries the scopes the caller asks for (SCOPES; the eval kit adds its
 * run-history reads). It expires after N8N_API_KEY_DAYS (90). It is kept in
 * the env file with its id, scopes, the file's tag, and the fingerprint the
 * tag was made for (N8N_API_KEY, _ID, _SCOPES, _TAG, _TAG_OF), all written
 * at once. A later run reuses it. It mints again when:
 * - n8n refuses the key;
 * - the key has less than a week left (half its life, for a short one);
 * - its scopes are not exactly the ones asked for;
 * - its id is not one n8n lists as this file's key;
 * - or with --rotate.
 * Every provisioning run deletes every other key THIS env file minted (its
 * tag in the label), which is n8n's revocation: the old key answers 401 from
 * then on. That includes one a previous run failed to delete. A second env
 * file provisioning the same n8n keeps its own key, a copy of this one
 * included (it mints under a tag of its own). Every mint signs in as
 * the owner, so N8N_OWNER_PASSWORD is the profile's standing secret,
 * stronger than the key. A password over 72 bytes is refused: bcrypt reads
 * no further.
 *
 * Everything else goes through `/api/v1`. Credentials are created or patched
 * from the credential templates, with values read from the env file. They
 * land in n8n's encrypted store, and no workflow reads a secret from its
 * environment (N8N_BLOCK_ENV_ACCESS_IN_NODE). Workflows are created or
 * replaced from the templates, then published. A replaced workflow loses any
 * edit made in the editor: the template is the source.
 *
 * Nothing is written until every template checks out:
 * - A value that is a brain key (its hash in MCP_ACCESS_KEYS, or the legacy
 *   MCP_ACCESS_KEY, which is write) must sit in a credential that declares a
 *   `brainScope`. The key's scope must equal that declared scope, and it is
 *   never write.
 * - None of OB1's own keys sits in two credentials: the runner's key, the
 *   two inbound keys and the brain's are each one job (sharedSecrets).
 * - Every credential id a workflow names must be declared, and every
 *   workflow it names (`ob1wf:<template file stem>`) must be a template.
 *
 * SMD-2212's templates add four things:
 * - A credential marked `optional` whose value is unset (the act tool's
 *   Linear key) is skipped, with every workflow that needs it, and the run
 *   says so.
 * - A workflow named by reference loads first, and the reference becomes its
 *   id: the act tool's MCP endpoint calls its sub-workflow by id.
 * - A `*.per-pipeline.json` template loads once per pipeline in the import
 *   runner's allowlist (runner.ts, pipelines.json), filled by instanceFor.
 * - What a run no longer produces is unloaded: a skipped workflow, or an
 *   import instance whose pipeline left the allowlist, is unpublished; a
 *   skipped optional credential is deleted.
 *
 * A plugin's workflows (SMD-5502) load in the same run, from the checkout:
 * - The plugins are OB1_PLUGINS's, read from the env file. Each one's
 *   `plugins/<name>/workflows/` entries with `.json` in their names are read
 *   against the rules of workflow-rules.ts, the ones check 31 reads, and one
 *   that breaks a rule, or is not named as a workflow file, refuses the run
 *   before anything is written, as a misplaced brain credential does.
 * - Their credentials are made here, not declared in a file: the trigger
 *   key's (OB1_TRIGGER_KEY, the header `x-ob1-trigger`), which each plugin
 *   workflow's Webhook trigger checks, and each plugin's own `run` key's
 *   (OB1_RUN_KEYS, `plugin=key` pairs), pinned to the REST core's run
 *   listener, where a workflow's brain calls go (SMD-5670). The
 *   brain-key rule takes the `run` scope for that credential alone. Neither
 *   key is minted here (SMD-5675): one that is missing refuses the run.
 * - A workflow file names a credential by a placeholder id, which is replaced
 *   by n8n's own in the parsed workflow, from its own plugin's credentials
 *   alone.
 * - What a run no longer loads, it unloads: a plugin taken out of
 *   OB1_PLUGINS, a workflow renamed in its file or whose file and
 *   declaration were deleted, a plugin gone from the checkout. The workflows are unpublished, told by a
 *   credential a node names (a plugin's own, or the trigger key's) or by a
 *   file's name with one of its node ids, and the credentials deleted, told
 *   by the names this step gives them.
 * - The plugins' part comes last and whole (its comment in provision() gives
 *   its steps and why they come in that order): the templates' credentials,
 *   the templates and their unloading are done first, as they were before.
 *   A step of it that fails (a listing, an unpublish, a credential, a
 *   workflow n8n refuses or whose settings it does not hold as its file
 *   gives them, a delete) keeps no step that does not rest on it from being
 *   done, and fails the run at its end, with every failure named and what
 *   the run unloaded. Where anything before the deletions failed, no
 *   plugin's credential is deleted: a workflow still published may name one.
 * - A load replaces the plugin's own workflow of the name and no other: one
 *   n8n holds under that name with no credential of a plugin's and no node
 *   id of the file is an operator's, and is left as it is. Where n8n holds
 *   workflows of the name and none is the plugin's own, the file is not
 *   loaded, and the run fails at its end naming the clash (SMD-5708).
 * - A plugin's workflow is published only while n8n holds the settings its
 *   file gives, as given, and no other: n8n keeps a setting a write leaves
 *   out, so one set in n8n's editor would outlive every load.
 * - A failed credential call's message keeps n8n's answer only where the
 *   answer is not seen to hold what the credential keeps secret, by a
 *   bounded reading (credentialCallError).
 *
 * Nothing secret is printed. The eval kit imports this module and provisions
 * through it (evals/orchestration/n8n.ts), so the kit tests these bytes.
 */
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "../../db/env.ts";
import { setEnvValue, setEnvValues, singleQuoted } from "../env-file.ts";
import { hashKey, KEY_HEADERS, parseKeyRecords, type Scope } from "../../server-portable/auth.ts";
import { shownUrl, splitUserinfo } from "../../server-portable/embed.ts";
import { DECLARATIONS_FILE, declaredWorkflows, DEFAULT_DEADLINE_S, NOT_A_FILE, unmatchedWorkflows, type DeclaredWorkflows } from "../../server-portable/plugin-workflows.ts";
import { DEFAULT_TIMEOUT_S, loadPipelines, PIPELINES_FILE, scheduleOf, type Pipeline } from "./runner.ts";
import { BRAIN_HOST as RUN_HOST, KEY_CREDENTIAL_TYPE, factsOf, keepsEveryRule, PASSING_TEXT, PLANTED, PLANTED_FACTS, pluginFileProblems, problemText, runCredentialId, TRIGGER_CREDENTIAL_ID, TRIGGER_HEADER, triggerPath, WORKFLOW_FILE, workflowFileProblems, workflowProblems, workflowSetProblems, type WorkflowFacts } from "./workflow-rules.ts";

// The env writer lives in ../env-file.ts, shared with the authorization server's provisioning (SMD-2285); importers of this module keep these names.
export { setEnvValue, setEnvValues, singleQuoted };

export const HERE = dirname(fileURLToPath(import.meta.url));
/** The profile's own credentials — the keys its templates reference by placeholder id. */
export const PROFILE_CREDENTIALS = join(HERE, "credentials.template.json");
/** The profile's workflow templates (SMD-2212): the act tool and the import template. */
export const PROFILE_TEMPLATES = join(HERE, "templates");

/**
 * What provisioning calls, out of the 106 scopes n8n 2.40.6 offers (measured):
 * credentials and workflows, nothing else. The last two unload what a run no
 * longer produces: a workflow is unpublished, and a credential deleted, a
 * skipped optional one (SMD-2212) or one made for a plugin's workflows that
 * no longer load (SMD-5502). A caller that reads run history (the eval
 * kit) asks for execution:list and execution:read on top.
 */
export const SCOPES = [
  "credential:create", "credential:list", "credential:update",
  "workflow:create", "workflow:list", "workflow:read", "workflow:update", "workflow:activate",
  "workflow:deactivate", "credential:delete",
];
/** Every key this script mints carries this label prefix, then the env file's tag. A run revokes the others with its tag, never a key someone made by hand. */
export const KEY_LABEL = "ob1-provision";
const DEFAULT_KEY_DAYS = 90;
const RENEW_WITHIN_DAYS = 7;
export const DEFAULT_OWNER_EMAIL = "operator@ob1.local";

export type Options = {
  /** n8n's origin, e.g. http://127.0.0.1:5678. */
  base: string;
  /** The env file's values: owner password, keys, template variables. */
  env: Record<string, string>;
  /** Where N8N_API_KEY is kept; a mint rewrites those lines. */
  envFile: string;
  /** Credential template files, in order; a later file may not reuse a name. */
  credentials: string[];
  /** Workflow template files. */
  workflows: string[];
  /** Mint a new key even when the stored one is good, and revoke the rest. */
  rotate?: boolean;
  /** Revoke the live keys of a tag this file carries but was not made for (a moved file's old keys). */
  adopt?: boolean;
  /** Scopes beyond SCOPES this caller needs (the kit: its run-history reads). */
  extraScopes?: string[];
  /** The runner's allowlist: each `*.per-pipeline.json` template is loaded once per pipeline. None, no instances. */
  pipelines?: Pipeline[];
  /** The checkout's plugins, each with its workflow files (pluginsIn): the enabled ones' are loaded, and the others' unloaded. Left out, a run touches no plugin's workflow or credential; an empty list is a checkout with no plugin, and unloads every plugin's. */
  plugins?: PluginFiles[];
};

/**
 * A plugin of the checkout, as provisioning reads it (SMD-5502): whether
 * OB1_PLUGINS names it, the entries of its `workflows/` directory with `.json`
 * in their names, what its `workflows.json` declares of them (SMD-5503), and
 * its outside credentials, each in a
 * credential template's shape (`id`, `name`, `type`, `data` with `${NAME}`
 * placeholders). No manifest can declare an outside credential yet
 * (SMD-5503's third piece), so pluginsIn gives none, and a workflow that
 * names one is refused.
 */
export type PluginFiles = { plugin: string; enabled: boolean; files: string[]; declared: DeclaredWorkflows; credentials?: any[] };

export type KeyResult = { key: string; minted: boolean; revoked: number; expiresAt: number | null };

/** bcrypt reads 72 bytes. Bun pre-hashes a longer password and n8n's bcrypt truncates it, so the two would never agree. */
const MAX_PASSWORD_BYTES = 72;

/** A JWT's `exp` claim, unverified: n8n's keys are JWTs, and the verdict on one is n8n's. Null when there is none. */
export function keyExpiry(key: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

/**
 * Every request to n8n. A user and password in its URL (`--url
 * http://user:pass@host`, for a front before n8n) are taken out by embed.ts's
 * splitUserinfo (which says why) and sent as Basic (SMD-2894). n8n's own
 * credential, the key or the session, rides its header as before.
 */
function n8nFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const { base, basic } = splitUserinfo(url);
  const headers = new Headers(init.headers);
  if (basic) headers.set("authorization", `Basic ${basic}`);
  return fetch(base, { ...init, headers });
}

async function call(base: string, path: string, init: RequestInit, what: string): Promise<any> {
  const r = await n8nFetch(`${base}${path}`, init);
  const text = await r.text();
  if (!r.ok) throw new Error(`${what} ${path} → ${r.status}: ${text.slice(0, 300)}`);
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${what} ${path} → ${r.status}, not JSON: ${text.slice(0, 200)}`);
  }
}

/** One public-API call with the key. */
export const api = (base: string, key: string, method: string, path: string, body?: unknown) =>
  call(base, `/api/v1${path}`, { method, headers: { "content-type": "application/json", "X-N8N-API-KEY": key }, body: body === undefined ? undefined : JSON.stringify(body) }, method);

const JSON_HEADERS = { "content-type": "application/json" };

/**
 * `--init`: the profile's secrets, written where the env file has none. The
 * hash is re-derived when it does not match the password; an operator who
 * changes the password runs this again, then recreates n8n. Returns the names
 * written, never the values.
 */
export async function initSecrets(envFile: string): Promise<string[]> {
  const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const hex = (n: number) => randomBytes(n).toString("hex");
  const written: string[] = [];
  const put = (k: string, v: string) => { setEnvValue(envFile, k, v); env[k] = v; written.push(k); };
  if (!env.N8N_ENCRYPTION_KEY) put("N8N_ENCRYPTION_KEY", hex(32));
  // n8n wants a capital and a number in the owner's password. With no
  // password at all, one is made, and the hash follows it below.
  if (!env.N8N_OWNER_PASSWORD) put("N8N_OWNER_PASSWORD", `Ob1-${hex(12)}`);
  if (Buffer.byteLength(env.N8N_OWNER_PASSWORD) > MAX_PASSWORD_BYTES) throw new Error(`N8N_OWNER_PASSWORD is over ${MAX_PASSWORD_BYTES} bytes: bcrypt reads no further, and n8n and this script would disagree about it — choose a shorter one`);
  const hash = env.N8N_OWNER_PASSWORD_HASH;
  // Re-derived when it does not match the password, and rewritten when its
  // line is not single-quoted: a hand-written bare hash reaches n8n mangled.
  if (!hash || !singleQuoted(envFile, "N8N_OWNER_PASSWORD_HASH") || !(await Bun.password.verify(env.N8N_OWNER_PASSWORD, hash).catch(() => false))) {
    put("N8N_OWNER_PASSWORD_HASH", await Bun.password.hash(env.N8N_OWNER_PASSWORD, { algorithm: "bcrypt", cost: 10 }));
  }
  if (!env.N8N_MCP_KEY) put("N8N_MCP_KEY", hex(32));
  if (!env.N8N_WEBHOOK_KEY) put("N8N_WEBHOOK_KEY", hex(32));
  if (!env.OB1_RUNNER_KEY) put("OB1_RUNNER_KEY", hex(32));
  // The runner's database role (compose's orchestration-runner-role, SMD-2289): hex, which db/login-role.ts takes as it stands.
  if (!env.OB1_RUNNER_DB_PASSWORD) put("OB1_RUNNER_DB_PASSWORD", hex(32));
  return written;
}

/** Signed in as the owner n8n set from the environment: the session cookie the internal endpoints take. */
async function ownerSession(base: string, env: Record<string, string>): Promise<string> {
  const password = env.N8N_OWNER_PASSWORD;
  if (!password) throw new Error("N8N_OWNER_PASSWORD is not set in the env file — run `bun deploy/orchestration/provision.ts --init` (deploy/README.md, \"Orchestration\")");
  if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) throw new Error(`N8N_OWNER_PASSWORD is over ${MAX_PASSWORD_BYTES} bytes, which bcrypt does not read — choose a shorter one, run --init, and recreate n8n (compose --profile orchestration up -d n8n)`);
  // Checked here first: n8n's owner is the hash, and a hash out of step with
  // the password would otherwise read as n8n refusing the password.
  if (env.N8N_OWNER_PASSWORD_HASH && !(await Bun.password.verify(password, env.N8N_OWNER_PASSWORD_HASH).catch(() => false))) {
    throw new Error("N8N_OWNER_PASSWORD_HASH does not match N8N_OWNER_PASSWORD — run --init to re-derive it, then recreate n8n (compose --profile orchestration up -d n8n; a `compose restart` keeps the old hash), which sets the owner from it");
  }
  const email = env.N8N_OWNER_EMAIL || DEFAULT_OWNER_EMAIL;
  const login = await n8nFetch(`${base}/rest/login`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ emailOrLdapLoginId: email, password }) });
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  if (login.status === 429) throw new Error(`n8n rate-limits sign-in (5 a minute per email, n8n 2.40.6) and answered 429 — wait a minute and run again`);
  if (!login.ok || !cookie) {
    throw new Error(`n8n sign-in as ${email} failed (${login.status}): n8n sets its owner from N8N_OWNER_EMAIL and N8N_OWNER_PASSWORD_HASH at start — if either changed since n8n was created, recreate it (compose --profile orchestration up -d n8n; a 'compose restart' keeps the old values); an instance not managed that way has an owner of its own`);
  }
  return cookie;
}

type ListedKey = { id: string; label: string; expiresAt: number | null };
/** The owner's keys whose label contains KEY_LABEL (n8n's filter is a substring match; callers check the prefix). The list is paginated: one page of 250. */
async function listKeys(base: string, session: Record<string, string>): Promise<ListedKey[]> {
  const listed = await call(base, `/rest/api-keys?take=250&ownership=mine&label=${KEY_LABEL}`, { headers: session }, "list keys");
  const items = listed?.data?.items;
  if (!Array.isArray(items)) throw new Error(`list keys: n8n answered without data.items (${JSON.stringify(Object.keys(listed?.data ?? listed ?? {}))}) — the internal endpoint changed shape; re-run the eval kit against this image`);
  return items.map((k: any) => ({ id: String(k.id), label: String(k.label ?? ""), expiresAt: k.expiresAt ?? null }));
}

/**
 * Is this key one THIS env file minted? Each file tags its keys
 * (N8N_API_KEY_TAG). Two files provisioning one n8n would otherwise each
 * revoke the other's key on every run (review pass 2, measured): a laptop's
 * checkout and a server's, or a copied deploy/.env. A copy carries the tag,
 * though (review pass 3, measured). So a tag counts only beside the
 * fingerprint of the file it was made for (N8N_API_KEY_TAG_OF: the machine's
 * stable id and the file's real path). A copied or moved file then mints under
 * a tag of its own and sweeps nothing it inherited. It names the old tag's
 * live keys, and --adopt revokes them (a moved file's, never a copy in use).
 */
const mine = (label: string, tag: string | undefined) => tag !== undefined && label.startsWith(`${KEY_LABEL}-${tag}-`);

/**
 * The machine's stable id, where it has one: /etc/machine-id (Linux), the
 * platform UUID (macOS). Not the hostname, which on a Mac with no HostName set
 * follows the network, and in a one-off container is random (review pass 4,
 * measured: three hostnames for one file, each a new tag and a key left live).
 * Empty where there is none, and then the path alone decides.
 */
let machine: string | undefined;
export function machineId(): string {
  if (machine !== undefined) return machine;
  for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    const id = existsSync(f) ? readFileSync(f, "utf8").trim() : "";
    if (id) return (machine = id);
  }
  if (process.platform === "darwin") {
    const p = Bun.spawnSync(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], { stdout: "pipe", stderr: "ignore" });
    const id = /"IOPlatformUUID" = "([^"]+)"/.exec(p.stdout?.toString() ?? "")?.[1];
    if (id) return (machine = id);
  }
  return (machine = "");
}

/** The machine's id and the env file's real path, hashed: what a copy of the file, or the file moved, does not carry. */
export function fileFingerprint(envFile: string): string {
  const path = existsSync(envFile) ? realpathSync(envFile) : resolve(envFile);
  return createHash("sha256").update(`${machineId()}\0${path}`).digest("hex").slice(0, 12);
}

/** This file's own tag, or undefined when it has none or carries one made for another file. */
const ownTag = (o: Options) =>
  o.env.N8N_API_KEY_TAG && o.env.N8N_API_KEY_TAG_OF === fileFingerprint(o.envFile) ? o.env.N8N_API_KEY_TAG : undefined;

/**
 * Delete every other key this file minted: n8n's revocation. Returns how many
 * went, and whether `keep` was among the listed keys at all. A kept id n8n
 * does not list means the file's key and id disagree, and the caller mints
 * rather than trust either.
 */
async function revokeOthers(base: string, session: Record<string, string>, keep: string, tag: string | undefined): Promise<{ revoked: number; kept: boolean }> {
  const listed = await listKeys(base, session);
  const kept = listed.some((k) => k.id === keep && mine(k.label, tag));
  if (!kept) return { revoked: 0, kept };
  const stale = listed.filter((k) => mine(k.label, tag) && k.id !== keep);
  for (const k of stale) await call(base, `/rest/api-keys/${k.id}`, { method: "DELETE", headers: session }, "revoke key");
  return { revoked: stale.length, kept };
}

/** The keys this env file minted that n8n still holds, as the owner sees them: after a run, exactly one. */
export async function provisionedKeys(base: string, env: Record<string, string>, envFile: string): Promise<ListedKey[]> {
  const session = { ...JSON_HEADERS, cookie: await ownerSession(base, env) };
  const tag = env.N8N_API_KEY_TAG_OF === fileFingerprint(envFile) ? env.N8N_API_KEY_TAG : undefined;
  return (await listKeys(base, session)).filter((k) => mine(k.label, tag));
}

const wanted = (o: Options) => [...SCOPES, ...(o.extraScopes ?? [])];
/** The stored key's scopes are exactly the ones asked for: a broader key is replaced too, so a file the kit once used does not keep the kit's reads. */
const sameScopes = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * The stored key if n8n honours it, it covers the scopes asked for, and it is
 * not near its end. Otherwise a new one, written to the env file (with its id
 * and scopes) before any old key is revoked, so a run cut short never leaves
 * the file without a working key. Only a 401 or 403 counts as "not honoured".
 * A 503 while n8n starts, or a 429, is an error, not a reason to mint. No
 * sign-in on the reuse path: `provision` sweeps, not every caller.
 */
export async function ensureApiKey(o: Options): Promise<KeyResult> {
  const days = Number(o.env.N8N_API_KEY_DAYS || DEFAULT_KEY_DAYS);
  if (!Number.isFinite(days) || days <= 0) throw new Error(`N8N_API_KEY_DAYS must be a positive number of days, got "${o.env.N8N_API_KEY_DAYS}"`);
  const stored = o.env.N8N_API_KEY;
  const covers = sameScopes(wanted(o), (o.env.N8N_API_KEY_SCOPES ?? "").split(",").filter(Boolean));
  // A file carrying another file's tag (a copy) mints its own key rather than
  // share one: sharing is what let each file's next mint revoke the other's.
  const inherited = Boolean(o.env.N8N_API_KEY_TAG) && ownTag(o) === undefined;
  if (stored && !o.rotate && covers && !inherited) {
    const probe = await n8nFetch(`${o.base}/api/v1/workflows?limit=1`, { headers: { "X-N8N-API-KEY": stored } });
    const exp = keyExpiry(stored);
    // A week, or half the key's life when N8N_API_KEY_DAYS is shorter than two:
    // a 3-day key would otherwise be re-minted on every run.
    const fresh = exp === null || exp - Date.now() / 1000 > Math.min(RENEW_WITHIN_DAYS, days / 2) * 86400;
    if (probe.ok && fresh) return { key: stored, minted: false, revoked: 0, expiresAt: exp };
    if (!probe.ok && probe.status !== 401 && probe.status !== 403) throw new Error(`n8n's API answered ${probe.status} to the stored key; not minting another`);
  }
  const session = { ...JSON_HEADERS, cookie: await ownerSession(o.base, o.env) };
  const expiresAt = Math.floor(Date.now() / 1000 + days * 86400);
  const tag = ownTag(o) ?? randomBytes(4).toString("hex");
  const minted = await call(o.base, "/rest/api-keys", {
    method: "POST", headers: session,
    body: JSON.stringify({ label: `${KEY_LABEL}-${tag}-${new Date().toISOString()}`, scopes: wanted(o), expiresAt }),
  }, "mint key");
  const lines = {
    N8N_API_KEY: String(minted.data.rawApiKey), N8N_API_KEY_ID: String(minted.data.id), N8N_API_KEY_SCOPES: wanted(o).join(","),
    N8N_API_KEY_TAG: tag, N8N_API_KEY_TAG_OF: fileFingerprint(o.envFile),
  };
  setEnvValues(o.envFile, lines);
  Object.assign(o.env, lines);
  const { revoked } = await revokeOthers(o.base, session, lines.N8N_API_KEY_ID, tag);
  return { key: lines.N8N_API_KEY, minted: true, revoked, expiresAt: keyExpiry(lines.N8N_API_KEY) ?? expiresAt };
}

/** The names --init writes. A stack provisioned before one was added (OB1_RUNNER_KEY, SMD-2212) is told to run it (review pass 2). */
const INIT_WRITES = ["N8N_ENCRYPTION_KEY", "N8N_OWNER_PASSWORD", "N8N_OWNER_PASSWORD_HASH", "N8N_MCP_KEY", "N8N_WEBHOOK_KEY", "OB1_RUNNER_KEY", "OB1_RUNNER_DB_PASSWORD"];

/** A template's `${NAME}` placeholders filled from the env. The rendered text is never written to disk. */
function render(template: string, env: Record<string, string>, file: string): string {
  return template.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${file} names ${k}, which the env file does not set${INIT_WRITES.includes(k) ? " — run `bun deploy/orchestration/provision.ts --init` (with the same --env-file), which writes it" : ""}`);
    return JSON.stringify(v).slice(1, -1);
  });
}

/**
 * Every string anywhere under a value, and every token inside each. The brain
 * takes a key as `Authorization: Bearer <key>` and as `?key=<key>`
 * (server-portable/auth.ts presentedKeys), so a key inside a longer string
 * is still a key (review pass 2).
 */
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
const candidates = (v: unknown) => [...new Set(strings(v).flatMap((s) => [s, ...s.split(/[\s?&=,;:"'\/#]+/)]).filter(Boolean))];

/**
 * The brain-key rule. Any string in a credential whose hash is a brain key
 * makes it a brain credential, whatever the credential's type or header. It
 * must declare `brainScope` (capture or read), and the key's scope must be
 * exactly that. A declared brain credential whose key is not listed would
 * fail at run time, so it is refused too. The legacy single MCP_ACCESS_KEY
 * is write scope (server-portable/auth.ts). No workflow holds a write key
 * (decision 4 of docs/orchestration-tool.md), and ingestion's credential
 * cannot silently carry a read key (decision 7). A declared brain credential
 * must also be pinned to the REST core's host alone (brainPinProblem).
 * `pluginRun` is for the one credential a plugin's workflows present to the
 * brain (SMD-5502): it declares `run`, its key's scope must be `run`, and its
 * pin is the run listener's host, not the main listener's.
 * Which plugin a `run` key is for is not in the env file, so it is not
 * checked here; that no two plugins hold one key is the plan's to hold
 * (planPluginWorkflows), whatever the key's length.
 */
export function checkBrainKey(credential: any, env: Record<string, string>, pluginRun = false): void {
  const records = brainKeyRecords(env);
  const declared: string | undefined = credential.brainScope;
  // `run` is a brain scope for the credential provisioning itself makes for a plugin's workflows, and for no other
  // (SMD-5502): that one declares run and nothing else, and no template's may.
  if (pluginRun && declared !== "run") throw new Error(`credential "${credential.name}" is a plugin's run credential and declares brainScope ${declared ?? "none"} — it carries its plugin's run key and no other`);
  if (!pluginRun && declared !== undefined && declared !== "capture" && declared !== "read") throw new Error(`credential "${credential.name}" declares brainScope ${declared} — a workflow's brain credential is capture or read`);
  const hits = candidates(credential.data).map(hashKey).flatMap((h) => records.filter((r) => r.sha256 === h));
  // A plugin's run credential is filled by provisioning from OB1_RUN_KEYS, and its value is sent whole in a header the
  // REST core hashes whole. So it must BE a key, not hold one: a value with a comma, a quote or a second pair beside
  // the key would pass the token read above, load, and be refused at every call, with another plugin's key in it.
  if (pluginRun && hits.length > 0 && !records.some((r) => r.sha256 === hashKey(String(credential.data?.value ?? "")))) {
    throw new Error(`credential "${credential.name}": its value is not a run key as it stands, though part of it is a brain key (${hits[0].name}) — ${RUN_KEYS_ENV}'s pairs are separated by spaces, and a pair's key is the key alone, with no quote, comma or second pair beside it`);
  }
  const holds = pluginRun ? "a plugin's run credential holds its plugin's run key" : "a workflow holds a capture key (or, for an eval's read tool, a read key)";
  for (const r of hits) {
    if (r.scope === "write") throw new Error(`credential "${credential.name}": it holds ${r.name}, a WRITE-scope brain key — ${holds}, never a write key`);
    // A forwarder is no caller's key, but in the REST core's forwarder slot it will
    // name the actor of another key's request (SMD-2284): the MCP server's alone.
    // Said by name, whatever brainScope the template declares.
    if (r.scope === "forward") throw new Error(`credential "${credential.name}": it holds ${r.name}, a FORWARD-scope brain key — the MCP server's own, which names who carried another key's request; ${holds}`);
    // The run path's two keys (SMD-5499), said by name as a forwarder's is: no template holds either. A plugin's
    // workflows hold their plugin's run key, in the one credential provisioning makes for them (SMD-5502); the
    // coordinate key is the coordinator's alone.
    if (r.scope === "run" && !pluginRun) throw new Error(`credential "${credential.name}": it holds ${r.name}, a RUN-scope brain key — n8n's for a plugin's run, which no template holds; a workflow holds a capture key (or, for an eval's read tool, a read key)`);
    if (r.scope === "coordinate") throw new Error(`credential "${credential.name}": it holds ${r.name}, a COORDINATE-scope brain key — the coordinator's own, which opens runs and reports their end; ${holds}`);
    if (!declared) throw new Error(`credential "${credential.name}": it holds the brain key ${r.name} (${r.scope}) but declares no brainScope — if it is meant to carry a brain key, add "brainScope": "${r.scope}" to its template; if it is an inbound key or a vendor's, it must not reuse a brain key's value`);
    if (r.scope !== declared && pluginRun) throw new Error(`credential "${credential.name}" is a plugin's run credential and holds ${r.name}, a ${r.scope}-scope key — ${RUN_KEYS_ENV} takes run-scope keys (cd server-portable && bun keygen.ts --name <a name> --scope run)`);
    if (r.scope !== declared) throw new Error(`credential "${credential.name}" declares brainScope ${declared} and holds ${r.name}, a ${r.scope}-scope key — mint a ${declared} key (server-portable/keygen.ts --scope ${declared})`);
  }
  if (pluginRun && hits.length === 0) throw new Error(`credential "${credential.name}": its key's hash is not in MCP_ACCESS_KEYS — add the line keygen printed for this key, or mint one (cd server-portable && bun keygen.ts --name <a name> --scope run) and put it in ${RUN_KEYS_ENV}, then recreate the REST core, which reads the list; this step reads MCP_ACCESS_KEYS from one line of the env file, with no comment after it`);
  if (declared && hits.length === 0) throw new Error(`credential "${credential.name}": its brain key's hash is not in MCP_ACCESS_KEYS — mint it with server-portable/keygen.ts --scope ${declared} and add the line keygen prints`);
  const unpinned = declared ? brainPinProblem(credential, pluginRun) : undefined;
  if (unpinned) throw new Error(`credential "${credential.name}": ${unpinned}`);
}

/** The brain's keys as the env file lists them: MCP_ACCESS_KEYS' records, and the legacy single key, which is write. */
function brainKeyRecords(env: Record<string, string>): { name: string; scope: Scope; sha256: string }[] {
  const records: { name: string; scope: Scope; sha256: string }[] = [...parseKeyRecords(env.MCP_ACCESS_KEYS ?? "").keys];
  if (env.MCP_ACCESS_KEY) records.push({ name: "MCP_ACCESS_KEY (legacy)", scope: "write", sha256: hashKey(env.MCP_ACCESS_KEY) });
  return records;
}
/** The brain keys anywhere under a value, by the record each hashes to: whole strings and the tokens inside them, as checkBrainKey reads. */
function brainKeysIn(value: unknown, env: Record<string, string>): { name: string; scope: Scope }[] {
  const records = brainKeyRecords(env);
  return candidates(value).map(hashKey).flatMap((h) => records.filter((r) => r.sha256 === h));
}

/**
 * The REST core's name on `egress`, the one host a template's brain credential is sent to (SMD-2295). Not the rules
 * module's constant of the same name, which since SMD-5670 is the run listener's host and is RUN_HOST here.
 */
export const BRAIN_HOST = "api";

/**
 * A brain credential is pinned to the REST core's host alone (SMD-2211's pin,
 * SMD-2295's host): n8n then refuses to send it anywhere else, from an HTTP
 * Request node or an MCP Client node alike, a redirect off the host
 * included (measured on n8n 2.40.6, docs/orchestration-tool.md posture
 * step 2). A pin naming another host as well, or none, is refused. Returns
 * the problem, or undefined. Pure, for the self-check.
 *
 * Which host that is depends on whose credential it is. A template's goes to
 * the REST core's main listener, `api` on `egress`. A plugin's `run`
 * credential (`pluginRun`) goes to its run listener, RUN_HOST on `runs`,
 * where the REST core serves run calls alone (SMD-5670): the host the rules
 * module holds a workflow's brain calls to. Neither is taken for the other.
 */
export function brainPinProblem(credential: any, pluginRun = false): string | undefined {
  const data = credential?.data ?? {};
  const host = pluginRun ? RUN_HOST : BRAIN_HOST;
  if (data.allowedHttpRequestDomains === "domains" && data.allowedDomains === host) return undefined;
  return `${pluginRun ? "a plugin's run credential is pinned to the REST core's run listener alone" : "a brain credential is pinned to the REST core's host alone"}: set "allowedHttpRequestDomains": "domains" and "allowedDomains": "${host}" (it has allowedHttpRequestDomains ${JSON.stringify(data.allowedHttpRequestDomains ?? null)}, allowedDomains ${JSON.stringify(data.allowedDomains ?? null)})`;
}

/** Every credential id a workflow's nodes name must be one the credential templates declare. Returns the problems. */
export function undeclaredCredentials(workflow: any, declared: Set<string>, file: string): string[] {
  return (workflow.nodes ?? []).flatMap((node: any) => (Object.values(node.credentials ?? {}) as any[])
    .filter((c) => !declared.has(c.id))
    .map((c) => `${file}: node "${node.name}" names credential ${c.id}, which no credential template declares`));
}

/** The fields of a credential's data that are settings n8n reads, not secrets: a header's name, and the domain pin. */
const SETTING_FIELDS = new Set(["name", "allowedHttpRequestDomains", "allowedDomains"]);
/** How much of a value in a row an answer must hold to be taken as holding the value. */
const SECRET_RUN = 8;

/**
 * A failed credential call's message, as it may be said. call()'s message ends
 * with the start of n8n's answer, cut at 300 characters, and an answer may
 * quote what it was sent. So the answer is kept only where it is not seen to
 * hold what the credential keeps secret: no value of four characters or more
 * but the settings above (a `name` is one in a header's or a query's
 * credential, and in one given with no type), a number included, whole or any eight characters of
 * it in a row, in any letter case, with backslashes taken out (JSON's
 * escapes, once or twice over) and %XX read; and no beginning of one, of four
 * or more, where the answer is cut. Where it may hold one, the call and its
 * status are said and the answer is not. n8n's reason for refusing a
 * credential's type or a field is kept, and a key is not. Not seen: a value
 * spelled some other way (base64, HTML's escapes, a character as \u), one
 * under four characters, and what the credential held before a patch.
 */
export function credentialCallError(message: string, c: { name: string; type?: string; data?: unknown }): string {
  const head = /^(.*? → \d{3}(?:, not JSON)?): /.exec(message)?.[1];
  if (head === undefined) return message;
  const fold = (s: string) => s.replace(/%[0-9a-f]{2}/gi, (code) => String.fromCharCode(parseInt(code.slice(1), 16))).replaceAll("\\", "").toLowerCase();
  const answer = fold(message.slice(head.length));
  const leaves = (v: unknown): string[] => (typeof v === "string" || typeof v === "number" ? [String(v)] : v && typeof v === "object" ? Object.values(v).flatMap(leaves) : []);
  const nameIsSetting = c.type === undefined || OWN_KEY_FIELDS[c.type] === "value";
  const data = c.data && typeof c.data === "object" ? (c.data as Record<string, unknown>) : {};
  const secrets = leaves(Object.fromEntries(Object.entries(data).filter(([field]) => !SETTING_FIELDS.has(field) || (field === "name" && !nameIsSetting)))).map(fold).filter((s) => s.length >= 4);
  const within = (s: string) => { for (let from = 0; from + Math.min(SECRET_RUN, s.length) <= s.length; from++) if (answer.includes(s.slice(from, from + SECRET_RUN))) return true; return false; };
  const cut = (s: string) => { for (let n = Math.min(s.length - 1, answer.length); n >= 4; n--) if (answer.endsWith(s.slice(0, n))) return true; return false; };
  return secrets.some((s) => within(s) || cut(s)) ? `${head} (the rest of n8n's answer is left out: it holds part of what credential "${c.name}" holds)` : message;
}

/** The credential types that carry OB1's own keys (the inbound keys, the runner's, the brain's), as against a vendor's own type, and the one field of each that is the secret: a Basic credential's user name is not one (review pass 2). */
const OWN_KEY_FIELDS: Record<string, string> = { httpHeaderAuth: "value", httpQueryAuth: "value", httpBearerAuth: "token", httpBasicAuth: "password" };

/**
 * None of OB1's own keys sits in any other credential. Each does one job: the
 * runner's, an inbound path's, the brain's capture. A key reused would let
 * whoever holds it for one job do the other. That rule keeps the runner's key
 * and the two inbound keys apart (SMD-2212). An own key is a value in a
 * generic-auth credential (a header, a query, a bearer), and it is looked for
 * in every other credential of any type, and inside longer strings
 * (`Bearer <key>`, `?key=`), as checkBrainKey looks (review pass 1: the
 * runner's key as a vendor's key, or as a bearer, went through). A brain key
 * reused is refused by checkBrainKey too. A vendor's key, in the vendor's own
 * type, may serve two templates: the eval kit's Linear lookup and the act tool
 * share one. Returns the problems, naming the credentials, never the value.
 */
export function sharedSecrets(creds: { name: string; type?: string; data?: Record<string, unknown> }[]): string[] {
  const own = (c: { type?: string; data?: Record<string, unknown> }) => {
    const v = c.data?.[OWN_KEY_FIELDS[c.type ?? ""] ?? ""];
    return typeof v === "string" && v.length >= 16 ? [v] : [];
  };
  const secretsOf = (c: { data?: Record<string, unknown> }) => candidates(Object.fromEntries(Object.entries(c.data ?? {}).filter(([field]) => !SETTING_FIELDS.has(field))));
  const pairs = new Set<string>();
  for (const c of creds) for (const key of own(c)) for (const other of creds) {
    if (other !== c && other.name !== c.name && secretsOf(other).includes(key)) pairs.add([c.name, other.name].sort().join("\u0000"));
  }
  return [...pairs].map((pair) => {
    const [a, b] = pair.split("\u0000");
    return `credentials "${a}" and "${b}" hold the same secret — each key does one job, so each needs a value of its own (--init writes one for each key it makes)`;
  });
}

/** A per-pipeline template's suffix: it is loaded once for each pipeline in the runner's allowlist. */
export const PER_PIPELINE = ".per-pipeline.json";
/** A template's name for another template's workflow: `ob1wf:<file stem>` (`ob1wf:<stem>:<pipeline>` for an instance), replaced by the workflow's id when it loads. */
const REF_RE = /"ob1wf:([a-z0-9-]+(?::[a-z0-9-]+)?)"/g;
export const workflowRefs = (text: string) => [...new Set([...text.matchAll(REF_RE)].map((m) => m[1]))];
export const stemOf = (file: string) => basename(file).replace(/\.per-pipeline\.json$|\.json$/, "");

/** A UUID-shaped id derived from a seed: the same instance keeps the same webhook across runs, and no two instances share one. */
function derivedUuid(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * A per-pipeline template filled for one pipeline. In every string,
 * `{{pipeline}}` becomes the pipeline's name. A string that is exactly
 * `{{pipeline.everyHours}}` becomes its schedule, as a number. One that is
 * exactly `{{pipeline.webhookId}}` becomes a UUID derived from the template and
 * the name. One that is exactly `{{pipeline.timeoutMs}}` becomes how long n8n
 * waits for the runner: the runner's whole-run deadline (`timeoutS`,
 * OB1_RUNNER_TIMEOUT_S) and a minute more, so n8n never gives up on a run the
 * runner is still allowed to finish (review pass 1). Any other
 * `{{pipeline…}}` is refused, so a typo does not reach n8n as text. n8n's own
 * expressions (`={{ $json.x }}`) are left alone.
 */
export function instanceFor(template: unknown, p: Pipeline, stem: string, timeoutS = DEFAULT_TIMEOUT_S): any {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v === "{{pipeline.everyHours}}") return p.everyHours;
      if (v === "{{pipeline.schedule}}") return scheduleOf(p.everyHours);
      if (v === "{{pipeline.webhookId}}") return derivedUuid(`${stem}:${p.name}`);
      if (v === "{{pipeline.timeoutMs}}") return (timeoutS + 60) * 1000;
      const out = v.replaceAll("{{pipeline}}", p.name);
      // `pipeline` then anything up to the braces: `{{pipelines}}` is a typo too (review pass 1).
      const left = /\{\{\s*pipeline[^}]*\}\}/.exec(out);
      if (left) throw new Error(`${stem}${PER_PIPELINE}: ${left[0]} is not a pipeline placeholder here ({{pipeline}} anywhere; {{pipeline.everyHours}}, {{pipeline.schedule}}, {{pipeline.webhookId}}, {{pipeline.timeoutMs}} as a whole value)`);
      return out;
    }
    if (Array.isArray(v)) return v.map(walk);
    // Keys too: n8n keys `connections` by node name, so a name with {{pipeline}} must be filled there as well (review pass 2).
    // A key is text: a typed placeholder there (a whole value's) is refused, not turned into "[object Object]" (review pass 3).
    const key = (k: string) => { const out = walk(k); if (typeof out !== "string") throw new Error(`${stem}${PER_PIPELINE}: ${k} stands for a value and cannot be a key`); return out; };
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [key(k), walk(x)]));
    return v;
  };
  return walk(template);
}

/** The names a per-pipeline template's instances carry: its name with `{{pipeline}}` standing for any pipeline's. */
export function instanceNamePattern(templateName: string): RegExp {
  const esc = templateName.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
  return new RegExp(`^${esc.split("\\{\\{pipeline\\}\\}").join("[a-z][a-z0-9-]{0,39}")}$`);
}

/** Workflow template files under a directory, sorted; none when it does not exist. */
export function templatesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => join(dir, f));
}

// ── A plugin's workflows (SMD-5502) ──────────────────────────────────────────

/** Where the checkout keeps its plugins. */
export const PLUGINS_DIR = join(HERE, "..", "..", "plugins");
/** The plugins the command line hands provision(): the checkout's, with those the env file's OB1_PLUGINS names enabled. */
export const cliPlugins = (env: Record<string, string>): PluginFiles[] => pluginsIn(PLUGINS_DIR, env.OB1_PLUGINS);
/** The env file's name for the trigger key: one random value, which the coordinator's dispatch is to send (SMD-5504) and every plugin workflow's Webhook trigger checks. Not a brain key. */
export const TRIGGER_KEY_ENV = "OB1_TRIGGER_KEY";
/** The env file's name for the plugins' `run` keys: `plugin=key` pairs separated by spaces, the form OB1_HOOK_SECRETS has. */
export const RUN_KEYS_ENV = "OB1_RUN_KEYS";
/** n8n's names for the credentials provisioning makes for plugin workflows. A credential is kept, patched and deleted by its name. */
export const TRIGGER_CREDENTIAL_NAME = "OB1 run trigger";
export const runCredentialName = (plugin: string) => `OB1 run — ${plugin}`;
export const outsideCredentialName = (plugin: string, id: string) => `OB1 plugin ${plugin} — ${id}`;
/** The shortest trigger key taken: what `openssl rand -hex 16` gives. */
const MIN_TRIGGER_KEY = 32;

const isDirectory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const isRegularFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * The checkout's plugins: each directory of `dir` that holds an `index.ts`,
 * with whether OB1_PLUGINS names it and the `.json` entries of its
 * `workflows/` directory. OB1_PLUGINS' value is split as the servers split it
 * (server-portable/core/plugins.ts, pluginNames): comma-separated, each
 * trimmed, blanks dropped. A name it gives that is no plugin here, or gives
 * twice, is refused, as the servers refuse it: a typo would otherwise load
 * nothing and say nothing. The value comes from the env file as this step
 * reads it (db/env.ts), which keeps a comment after a value where compose
 * drops it, and with it the quotes around the value: both are dropped here
 * too, so the two read one line alike. That reader also trims the white
 * space before a comment that is the whole value (`OB1_PLUGINS= # none`),
 * so a value that begins with `#` is read as none. A
 * link is not followed: a plugin's directory and its `index.ts` are their
 * own, and what an enabled plugin has for `workflows` must be a directory of
 * its own. Its files are the entries with `.json` in their names, in any
 * case: one not named as a workflow file is then refused where it would
 * load, not passed over.
 */
export function pluginsIn(dir: string, enabledRaw: string | undefined): PluginFiles[] {
  const names = isDirectory(dir) ? readdirSync(dir).filter((d) => isDirectory(join(dir, d)) && isRegularFile(join(dir, d, "index.ts"))).sort() : [];
  // As the docblock says compose reads the line: a comment (white space and a #, or a # first) is dropped to the
  // line's end, then the quotes. A stack whose servers start on the line must not be refused here.
  const bare = (enabledRaw ?? "").replace(/(^|\s)#.*$/, "").trim();
  const given = (/^(["']).*\1$/s.test(bare) ? bare.slice(1, -1) : bare).split(",").map((n) => n.trim()).filter(Boolean);
  const enabled = new Set(given);
  const unknown = [...enabled].filter((n) => !names.includes(n));
  // An entry is said by its place, never its text: this setting sits beside the keys in the env file, and a key or
  // a password pasted here can have a name's shape. The checkout's own plugins are named instead.
  if (unknown.length) throw new Error(`OB1_PLUGINS names ${unknown.map((n) => `its entry ${given.indexOf(n) + 1}`).join(", ")}, which ${unknown.length === 1 ? "is no plugin" : "are no plugins"} in this checkout (${dir}): its entries are plugins' names, separated by commas, and the plugins here are ${names.join(", ") || "none"}`);
  const twice = given.find((n, i) => given.indexOf(n) !== i);
  if (twice !== undefined) throw new Error(`OB1_PLUGINS names ${JSON.stringify(twice)} twice`);
  return names.map((plugin) => {
    const workflows = join(dir, plugin, "workflows");
    const there = lstatSync(workflows, { throwIfNoEntry: false }) !== undefined;
    if (there && !isDirectory(workflows) && enabled.has(plugin)) throw new Error(`plugins/${plugin}/workflows is not a directory of its own: a plugin's workflows are the files in it, and a link is not followed`);
    // Read for an enabled plugin alone: another's is check 31's to refuse, not this run's.
    const declarations = join(dir, plugin, DECLARATIONS_FILE);
    const has = enabled.has(plugin) && lstatSync(declarations, { throwIfNoEntry: false }) !== undefined;
    return { plugin, enabled: enabled.has(plugin), declared: has && !isRegularFile(declarations) ? NOT_A_FILE : declaredWorkflows(has ? readFileSync(declarations, "utf8") : null), files: isDirectory(workflows) ? readdirSync(workflows).filter((f) => /\.json/i.test(f)).sort().map((f) => join(workflows, f)) : [] };
  });
}

/**
 * OB1_RUN_KEYS read: `plugin=key` pairs separated by spaces, the first `=`
 * the separator. A pair with no `=`, an empty name or key, or a name given
 * twice is refused by the pair's position, never by its text: a pair written
 * the wrong way round has its key where the name goes.
 */
export function runKeysOf(raw: string | undefined): { keys: Map<string, string>; problem: string | null } {
  const keys = new Map<string, string>();
  for (const [i, pair] of (raw ?? "").split(/\s+/).filter(Boolean).entries()) {
    const at = pair.indexOf("=");
    const name = at > 0 ? pair.slice(0, at) : "";
    if (!name || at === pair.length - 1) return { keys: new Map(), problem: `${RUN_KEYS_ENV}'s entry ${i + 1} is not plugin=key (pairs are separated by spaces, and a comment after the value is read as part of it)` };
    const first = [...keys.keys()].indexOf(name);
    if (first >= 0) return { keys: new Map(), problem: `${RUN_KEYS_ENV}'s entries ${first + 1} and ${i + 1} name one plugin` };
    keys.set(name, pair.slice(at + 1));
  }
  return { keys, problem: null };
}

/** A credential provisioning makes for plugin workflows: the plugin whose workflows may name it (null: every plugin's, the trigger key's), the id a workflow file names it by, and what n8n is given. */
type PluginCredential = { plugin: string | null; ref: string; c: { name: string; type: string; brainScope?: string; data: Record<string, unknown> } };
/** A plugin's workflow as it is to load: its file, by its place in the checkout, and its parsed JSON. */
type PluginFlow = { plugin: string; file: string; workflow: any };
/** What a file of the checkout gives a workflow of a plugin this run does not load, its name and its nodes' ids: one of the two things a workflow in n8n is told as that plugin's by. */
type KnownWorkflow = { plugin: string; name: string; nodeIds: Set<string> };
export type PluginPlan = { credentials: PluginCredential[]; flows: PluginFlow[]; known: KnownWorkflow[] };

/**
 * The plugin a credential's name says it is for, where the name is one
 * provisioning gives a plugin's `run` credential or one of its outside ones;
 * undefined for any other, the trigger key's among them. A credential is
 * provisioning's by its name, as it is kept and patched by it.
 */
export function pluginOfCredential(name: string): string | undefined {
  const PLUGIN = "([a-z][a-z0-9]*(?:-[a-z0-9]+)*)";
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
  // Each name made with a marker where the plugin's goes, so the two patterns follow the two names above.
  const [runLead, runTail] = runCredentialName("<>").split("<>");
  const [outsideLead, outsideTail] = outsideCredentialName("<>", "").split("<>");
  return new RegExp(`^${literal(runLead)}${PLUGIN}${literal(runTail)}$`).exec(name)?.[1] ?? new RegExp(`^${literal(outsideLead)}${PLUGIN}${literal(outsideTail)}.`).exec(name)?.[1];
}

/**
 * A plugin's workflow as n8n is given it: its name, nodes, connections and
 * settings, each credential a node names put in place from `own`, the
 * credentials of the workflow's own plugin: n8n's id for the file's id, and
 * n8n's name. The rules refuse an id that is no credential of the plugin's
 * before a run writes anything; one this map lacks is refused here all the
 * same, never loaded as it stands.
 */
export function placeCredentials(flow: PluginFlow, own: ReadonlyMap<string, { id: string; name: string }> | undefined): { name: string; nodes: any[]; connections: unknown; settings?: Record<string, unknown> } {
  const nodes = (flow.workflow.nodes as any[]).map((node) => (node.credentials === undefined ? node : {
    ...node,
    credentials: Object.fromEntries(Object.entries(node.credentials as Record<string, any>).map(([type, named]) => {
      const to = own?.get(named?.id);
      if (!to) throw new Error(`${flow.file}: node "${node.name}" names credential ${JSON.stringify(named?.id ?? null)}, which provisioning made no credential of plugin ${flow.plugin} for`);
      return [type, { id: to.id, name: to.name }];
    })),
  }));
  return { name: flow.workflow.name as string, nodes, connections: flow.workflow.connections, settings: flow.workflow.settings };
}

/** The one host n8n is told to send a credential to, where its data pins it to one (`allowedHttpRequestDomains: "domains"`, `allowedDomains`); undefined where it does not. */
const pinnedHost = (data: any): string | undefined => (data?.allowedHttpRequestDomains === "domains" && typeof data.allowedDomains === "string" ? data.allowedDomains : undefined);

/**
 * What the enabled plugins' workflows need, read and refused before anything
 * is written (SMD-5502). Every workflow file of an enabled plugin is read
 * against the rules of workflow-rules.ts, in its words, under its
 * declaration (SMD-5503: a file with none is refused) and, for rule 8, each outside credential with the host n8n itself is told to pin it
 * to. So "unpinned" and "pinned to a host of the stack" are said of n8n's own
 * pin, which is what stops a redirect into the stack (measured on 2.40.6:
 * plugins/README.md, "What the rules do not hold"). The credentials are:
 * - the trigger key's, from OB1_TRIGGER_KEY, in the header TRIGGER_HEADER. It
 *   is checked by a Webhook trigger and sent nowhere, so it has no pin;
 * - each plugin's `run` key's, from OB1_RUN_KEYS, in the header the REST core
 *   reads a key from, pinned to the REST core's run listener (RUN_HOST: the
 *   host the rules hold a workflow's brain calls to). checkBrainKey holds it
 *   to the `run` scope;
 * - each outside one, held to carry no brain key.
 * A plugin that is not enabled, or has no workflow file, needs none of them:
 * its files give `known` alone, which a workflow it left in n8n is told by.
 * Throws every problem at once; a problem names an env name or a credential,
 * never a value.
 */
export function planPluginWorkflows(plugins: readonly PluginFiles[], env: Record<string, string>): PluginPlan {
  const problems: string[] = [];
  const credentials: PluginCredential[] = [];
  const flows: PluginFlow[] = [];
  const known: KnownWorkflow[] = [];
  const said = (fn: () => void) => { try { fn(); } catch (e) { problems.push(e instanceof Error ? e.message : String(e)); } };
  // A name counts only under its plugin's, as the rules hold a loaded file's to be: a file that is not loaded is not read against them.
  const know = (plugin: string, workflow: any) => {
    if (typeof workflow?.name !== "string" || !workflow.name.startsWith(`${plugin}: `)) return;
    const nodes: any[] = Array.isArray(workflow.nodes) ? workflow.nodes : [];
    known.push({ plugin, name: workflow.name, nodeIds: new Set(nodes.map((n) => n?.id).filter((id): id is string => typeof id === "string" && id !== "")) });
  };
  const listed = new Set<string>();
  for (const p of plugins) { if (listed.has(p.plugin)) problems.push(`plugin ${p.plugin} is listed twice`); listed.add(p.plugin); }
  const loading = plugins.filter((p) => p.enabled && p.files.length > 0);
  const run = runKeysOf(env[RUN_KEYS_ENV]);
  if (loading.length) {
    const trigger = env[TRIGGER_KEY_ENV] ?? "";
    const whose = `the workflows of ${loading.map((p) => p.plugin).join(", ")}`;
    const brainKey = brainKeysIn({ value: trigger }, env)[0];
    if (!trigger) problems.push(`${whose} need ${TRIGGER_KEY_ENV}, which the env file does not set: a random value of its own (openssl rand -hex 32), which the coordinator's dispatch sends in ${TRIGGER_HEADER}`);
    // The coordinator is to read the same line through compose, which drops a comment after a value where this step keeps it: the two would hold different keys.
    else if (/[^\x21-\x7e]/.test(trigger)) problems.push(`${TRIGGER_KEY_ENV} holds white space, or a character a header does not carry: it is one value of printable ASCII, and a comment after it is read here as part of it (openssl rand -hex 32)`);
    else if (trigger.length < MIN_TRIGGER_KEY) problems.push(`${TRIGGER_KEY_ENV} is ${trigger.length} characters, under ${MIN_TRIGGER_KEY}: it is all that keeps a plugin's workflow from being started past the coordinator (openssl rand -hex 32)`);
    else if (brainKey) problems.push(`${TRIGGER_KEY_ENV} is a brain key (${brainKey.name}, ${brainKey.scope} scope): the trigger key is a random value of its own, which the brain knows nothing of (openssl rand -hex 32)`);
    else credentials.push({ plugin: null, ref: TRIGGER_CREDENTIAL_ID, c: { name: TRIGGER_CREDENTIAL_NAME, type: KEY_CREDENTIAL_TYPE, data: { name: TRIGGER_HEADER, value: trigger } } });
    if (run.problem) problems.push(run.problem);
    // By its place, never its name: a pair written the wrong way round has a key there.
    else for (const [i, name] of [...run.keys.keys()].entries()) if (!listed.has(name)) problems.push(`${RUN_KEYS_ENV}'s entry ${i + 1} names no plugin of this checkout`);
  }
  // No two plugins hold one run key, whatever its length: which plugin a key is for is not this step's to read, so this is all that keeps two apart here.
  const holders = new Map<string, string>();
  for (const p of plugins) {
    const at = (file: string) => `plugins/${p.plugin}/workflows/${basename(file)}`;
    if (p.enabled) {
      // Said of a plugin with no file too: its declared workflows would otherwise be unloaded, and nothing said (SMD-5503).
      for (const problem of p.declared.problems) problems.push(`plugins/${p.plugin}/${DECLARATIONS_FILE}: ${problem}`);
      // A file misnamed is refused for its name below, and not as undeclared too.
      for (const u of unmatchedWorkflows(p.plugin, p.declared, p.files.map((f) => basename(f)).filter((f) => WORKFLOW_FILE.test(f)))) problems.push(`${u.file === null ? `plugins/${p.plugin}/${DECLARATIONS_FILE}` : at(u.file)}: ${u.what}`);
    }
    if (!loading.includes(p)) {
      // Not loaded: its workflow files are read only for each one's name and node ids (`known`). A file that cannot be read here is check 31's to refuse, not this run's.
      for (const file of p.files) if (WORKFLOW_FILE.test(basename(file)) && isRegularFile(file)) { try { know(p.plugin, JSON.parse(readFileSync(file, "utf8"))); } catch { /* no workflow to know */ } }
      continue;
    }
    const key = run.keys.get(p.plugin);
    if (run.problem === null && !key) problems.push(`plugin ${p.plugin}'s workflows need its run key, which ${RUN_KEYS_ENV} does not give: mint one (cd server-portable && bun keygen.ts --name run-${p.plugin} --scope run), add ${p.plugin}=<the key> to ${RUN_KEYS_ENV} and the line keygen prints to MCP_ACCESS_KEYS, then recreate the REST core, which reads the list`);
    if (key) {
      const c = { name: runCredentialName(p.plugin), type: KEY_CREDENTIAL_TYPE, brainScope: "run", data: { name: KEY_HEADERS[0], value: key, allowedHttpRequestDomains: "domains", allowedDomains: RUN_HOST } };
      said(() => checkBrainKey(c, env, true));
      const first = holders.get(key);
      if (first !== undefined) problems.push(`plugins ${first} and ${p.plugin} are given one run key in ${RUN_KEYS_ENV}: each plugin's is its own`);
      else holders.set(key, p.plugin);
      credentials.push({ plugin: p.plugin, ref: runCredentialId(p.plugin), c });
    }
    const outside: { id: string; host: string }[] = [];
    for (const t of p.credentials ?? []) {
      const id = typeof t?.id === "string" ? t.id : "";
      if (!id) { problems.push(`plugin ${p.plugin}: an outside credential has no id`); continue; }
      if (t.brainScope !== undefined) { problems.push(`plugin ${p.plugin}: credential ${id} declares brainScope ${t.brainScope} — a plugin's one brain credential is its run key's, which provisioning makes`); continue; }
      if (typeof t.type !== "string" || t.type === "") { problems.push(`plugin ${p.plugin}: credential ${id} names no credential type`); continue; }
      said(() => {
        const data = JSON.parse(render(JSON.stringify(t.data ?? {}), env, `plugin ${p.plugin}'s credential ${id}`));
        const host = pinnedHost(data);
        if (host !== undefined && host !== host.trim().toLowerCase()) problems.push(`plugin ${p.plugin}: credential ${id} is pinned to ${JSON.stringify(host)}, which is not written as the rules read it: lower-case, with no space around it`);
        // The pin as n8n is given it is the fact rule 8 reads: none is "pinned to no host" there.
        outside.push({ id, host: host as string });
        const brainKey = brainKeysIn(data, env)[0];
        if (brainKey) { problems.push(`plugin ${p.plugin}: credential ${id} holds a brain key (${brainKey.name}, ${brainKey.scope} scope) — an outside credential carries none: a plugin's brain calls go by its run credential`); return; }
        credentials.push({ plugin: p.plugin, ref: id, c: { name: outsideCredentialName(p.plugin, id), type: String(t.type), data } });
      });
    }
    for (const file of p.files) {
      if (!WORKFLOW_FILE.test(basename(file))) { problems.push(`${at(file)}: is not named as a workflow file is: lower-case words and figures joined by single hyphens, a letter first, then .json`); continue; }
      if (!isRegularFile(file)) { problems.push(`${at(file)}: is not a regular file`); continue; }
      const text = readFileSync(file, "utf8");
      const flow = basename(file, ".json");
      const declaration = Object.hasOwn(p.declared.workflows, flow) ? p.declared.workflows[flow] : undefined;
      for (const found of pluginFileProblems(text, p.plugin, flow, declaration, DEFAULT_DEADLINE_S, outside)) problems.push(`${at(file)}: ${problemText(found)}`);
      try { flows.push({ plugin: p.plugin, file: at(file), workflow: JSON.parse(text) }); } catch { /* said above: it is not JSON */ }
    }
  }
  for (const found of workflowSetProblems(flows)) problems.push(`${found.file}: ${problemText(found)}`);
  if (problems.length) throw new Error(`plugin workflows refused: ${problems.join("; ")}`);
  return { credentials, flows, known };
}

/**
 * The whole step: check every template, then the key, the sweep,
 * credentials, workflows and publish, then the unloading of what a run no
 * longer loads and the enabled plugins' workflows (the plugins' part, below).
 * Returns what it did, for the summary. Prints nothing secret.
 */
export async function provision(o: Options): Promise<{ steps: string[]; key: KeyResult }> {
  // Everything read and checked before anything is written. A hash line
  // compose would interpolate reaches n8n mangled, and every sign-in then
  // fails with no clue why (review pass 2).
  if (o.env.N8N_OWNER_PASSWORD_HASH && !singleQuoted(o.envFile, "N8N_OWNER_PASSWORD_HASH")) {
    throw new Error("N8N_OWNER_PASSWORD_HASH's line is not single-quoted, so compose reads its `$`s as variables and n8n gets a mangled hash — run --init, which rewrites it quoted, then recreate n8n (compose --profile orchestration up -d n8n)");
  }
  const creds: { file: string; c: any }[] = [];
  // A credential is told as a plugin workflow's by its name alone, and unloaded as one. So no credential file's
  // credential takes such a name, with white space around it or not: it would be deleted by a run after the one that
  // made it, or, skipped for an unset value, take a plugin's own credential with it.
  const takenName = (name: unknown) => typeof name === "string" && (name.trim() === TRIGGER_CREDENTIAL_NAME || pluginOfCredential(name.trim()) !== undefined);
  const pluginsName = (file: string, name: string) => `${file}: credential "${name}" is named as provisioning names the credentials it makes for plugin workflows, and would be unloaded as one — give it another name`;
  // An optional credential (a vendor key an operator may not have, like the
  // act tool's Linear key) whose value is unset is skipped, and so is every
  // workflow that needs it. Said, never silent. A required one refuses the run.
  const skippedCreds = new Map<string, string>();
  const skippedCredNames: string[] = [];
  const declared = new Set<string>();
  for (const file of o.credentials) {
    for (const t of JSON.parse(readFileSync(file, "utf8")) as any[]) {
      declared.add(t.id);
      // Before its values are read: an optional credential whose value is unset is skipped, and its name deleted from n8n, so it is held here too.
      if (takenName(t.name)) throw new Error(pluginsName(file, t.name));
      try {
        creds.push({ file, c: JSON.parse(render(JSON.stringify(t), o.env, file)) });
      } catch (e) {
        const missing = /names ([A-Z0-9_]+), which the env file does not set/.exec((e as Error).message)?.[1];
        if (!t.optional || !missing) throw e;
        skippedCreds.set(t.id, `credential "${t.name}" (${missing} is not set)`);
        skippedCredNames.push(t.name);
      }
    }
  }
  const names = new Set<string>();
  for (const { file, c } of creds) {
    if (names.has(c.name)) throw new Error(`${file}: credential "${c.name}" is named twice across the credential files`);
    if (takenName(c.name)) throw new Error(pluginsName(file, c.name));
    names.add(c.name);
    checkBrainKey(c, o.env);
  }
  // The enabled plugins' workflows and what they need (SMD-5502), read and refused with the templates.
  const plan = planPluginWorkflows(o.plugins ?? [], o.env);
  const shared = sharedSecrets([...creds.map(({ c }) => c), ...plan.credentials.map(({ c }) => c)]);
  if (shared.length) throw new Error(shared.join("; "));
  // The runner's whole-run deadline, which an import instance's HTTP call must outwait.
  const runnerTimeoutS = Number(o.env.OB1_RUNNER_TIMEOUT_S?.trim() || DEFAULT_TIMEOUT_S);
  if (!Number.isFinite(runnerTimeoutS) || runnerTimeoutS <= 0) throw new Error(`OB1_RUNNER_TIMEOUT_S must be a positive number of seconds, got "${o.env.OB1_RUNNER_TIMEOUT_S}"`);
  // Each template once, and each per-pipeline template once per pipeline.
  const flows: { file: string; stem: string; text: string }[] = [];
  for (const file of o.workflows) {
    const text = readFileSync(file, "utf8");
    if (!file.endsWith(PER_PIPELINE)) { flows.push({ file, stem: stemOf(file), text }); continue; }
    for (const p of o.pipelines ?? []) flows.push({ file, stem: `${stemOf(file)}:${p.name}`, text: JSON.stringify(instanceFor(JSON.parse(text), p, stemOf(file), runnerTimeoutS)) });
  }
  const stems = new Set(flows.map((f) => f.stem));
  const nameOf = (text: string) => JSON.parse(text).name as string;
  const templateNames = new Set(flows.map((f) => nameOf(f.text)));
  const problems = [
    ...flows.flatMap(({ file, text }) => [
      ...undeclaredCredentials(JSON.parse(text), declared, file),
      ...workflowRefs(text).filter((r) => !stems.has(r)).map((r) => `${file}: names workflow ob1wf:${r}, which no template is`),
    ]),
    // A workflow is replaced by its name, so a plugin's and a template's of one name would take each other's place.
    ...plan.flows.filter((f) => templateNames.has(f.workflow.name)).map((f) => `${f.file}: its name (${f.workflow.name}) is a template's too: provisioning replaces a workflow by its name`),
  ];
  if (problems.length) throw new Error(problems.join("; "));
  // A workflow needing a skipped credential is skipped, then any workflow
  // naming a skipped one, until nothing changes: an MCP endpoint whose only
  // tool needs the Linear key does not load without it.
  const skippedFlows = new Map<string, string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const f of flows) {
      if (skippedFlows.has(f.stem)) continue;
      const nodes: any[] = JSON.parse(f.text).nodes ?? [];
      const cred = nodes.flatMap((n) => Object.values(n.credentials ?? {}) as any[]).find((c) => skippedCreds.has(c.id));
      const ref = workflowRefs(f.text).find((r) => skippedFlows.has(r));
      if (cred || ref) { skippedFlows.set(f.stem, cred ? `needs ${skippedCreds.get(cred.id)}` : `names ob1wf:${ref}, which was skipped`); changed = true; }
    }
  }
  // Loaded after the workflows they name, so each reference becomes an id. A cycle cannot be ordered and is refused.
  const ordered: typeof flows = [];
  const pending = flows.filter((f) => !skippedFlows.has(f.stem));
  while (pending.length) {
    const i = pending.findIndex((f) => workflowRefs(f.text).every((r) => ordered.some((d) => d.stem === r)));
    if (i < 0) throw new Error(`the templates ${pending.map((f) => f.stem).join(", ")} name each other in a cycle`);
    ordered.push(...pending.splice(i, 1));
  }

  // A tag this file carries but was not made for: a copy, or the file moved.
  // Read before the mint below replaces it.
  const inheritedTag = o.env.N8N_API_KEY_TAG && ownTag(o) === undefined ? o.env.N8N_API_KEY_TAG : undefined;
  let key = await ensureApiKey(o);
  if (!key.minted) {
    // The sweep: a key a previous run minted and then failed to delete is
    // still valid. The stored id must be one n8n lists as this file's key:
    // without it, or with an id the listing lacks, the one to keep is
    // unknown, so the run mints a fresh key, which revokes the rest.
    const tag = ownTag(o);
    const swept = o.env.N8N_API_KEY_ID && tag
      ? await revokeOthers(o.base, { ...JSON_HEADERS, cookie: await ownerSession(o.base, o.env) }, o.env.N8N_API_KEY_ID, tag)
      : { revoked: 0, kept: false };
    key = swept.kept ? { ...key, revoked: swept.revoked } : await ensureApiKey({ ...o, rotate: true });
    // The listing is redacted, so a hand-edited file whose key and id name two
    // different live keys passes the check above, and the sweep deletes the
    // file's own key. It is probed once more, and replaced if n8n now refuses it.
    if (!key.minted) {
      const after = await n8nFetch(`${o.base}/api/v1/workflows?limit=1`, { headers: { "X-N8N-API-KEY": key.key } });
      if (after.status === 401 || after.status === 403) key = await ensureApiKey({ ...o, rotate: true });
    }
  }
  const k = key.key;
  const heldCredentials = await listAll(o.base, k, "/credentials");
  const existing = new Map(heldCredentials.map((c) => [c.name as string, c.id as string]));
  const ids = new Map<string, string>();
  const n = { created: 0, patched: 0, workflowsCreated: 0, workflowsReplaced: 0, pluginCreated: 0, pluginReplaced: 0 };
  const upsert = async (c: { name: string; type?: string; data?: unknown }): Promise<string> => {
    let id = existing.get(c.name);
    try {
      // Patched every run, not kept: a key rotated in the env file reaches
      // n8n's store on the next run instead of waiting for a volume reset.
      if (id) { await api(o.base, k, "PATCH", `/credentials/${id}`, { name: c.name, type: c.type, data: c.data }); n.patched++; }
      else { id = (await api(o.base, k, "POST", "/credentials", { name: c.name, type: c.type, data: c.data })).id; n.created++; }
    } catch (e) {
      throw new Error(credentialCallError(e instanceof Error ? e.message : String(e), c));
    }
    return id as string;
  };
  for (const { c } of creds) ids.set(c.id, await upsert(c));
  // A workflow is created, or replaced, then published; `kept` runs between the two, on what n8n then holds. The one it
  // replaces is the first n8n has under its name, or `held` where the caller has read n8n's workflows already (null: none).
  const load = async (body: { name: string }, kept?: (id: string) => Promise<void>, held?: string | null): Promise<{ id: string; replaced: boolean }> => {
    if (held === undefined) {
      const page = await api(o.base, k, "GET", `/workflows?limit=250&name=${encodeURIComponent(body.name)}`);
      held = ((page.data as any[]).find((x) => x.name === body.name)?.id as string | undefined) ?? null;
    }
    const id: string = held ?? (await api(o.base, k, "POST", "/workflows", body)).id;
    if (held !== null) await api(o.base, k, "PUT", `/workflows/${held}`, body);
    await kept?.(id);
    await api(o.base, k, "POST", `/workflows/${id}/publish`, {});
    return { id, replaced: held !== null };
  };
  // The rules read a file's settings, and a setting n8n does not keep falls back to n8n's own default, which saves a
  // run (rule 1). So a plugin's workflow is published only while n8n holds every setting its file gives, as given: one
  // it does not is left unpublished, and one an earlier run published is unpublished, since it is the workflow n8n
  // already holds that an n8n renaming a setting would change. n8n 2.40.6 keeps the six the rules read (run).
  // A write to a published workflow takes effect with no publish (measured on 2.40.6: a run started after the write
  // and before any publish kept its data under settings the write gave). So between the write that replaces a published
  // workflow and this read, n8n runs what it was given, unread: the time of one request. Closing that would take
  // unpublishing every workflow ahead of its write, at every run, which stops each trigger for as long.
  const settingsKept = (body: { name: string; settings?: Record<string, unknown> }, published: boolean) => async (id: string) => {
    // A read that fails is asked once more, since the cost of taking it for the answer is a trigger stopped until
    // the next run. One that fails twice is no read: the workflow is treated as one whose settings n8n does not hold.
    const get = () => api(o.base, k, "GET", `/workflows/${id}`);
    const read: { settings?: any; unread?: string } = await get().catch(get).then((w) => ({ settings: w?.settings ?? {} }), (e) => ({ unread: e instanceof Error ? e.message : String(e) }));
    const lost = read.unread !== undefined ? [] : Object.entries(body.settings ?? {}).filter(([setting, given]) => JSON.stringify(read.settings[setting]) !== JSON.stringify(given)).map(([setting]) => setting);
    // And a setting n8n holds that the file does not give: n8n keeps one a write leaves out, so one set in n8n's
    // editor, an error workflow among them, which the rules refuse in a file, outlives every load. Two are let by: the
    // execution order, which the rules read and ask no value of, or a file that stops giving it would have its
    // workflow refused at every run for what n8n kept; and one n8n holds as nothing, since its API cannot take a
    // setting off, and an error workflow cleared through it stays as an empty string. All measured on 2.40.6, the
    // outliving for an error workflow and a caller policy, each written through its API; and 2.40.6 holds of a
    // loaded workflow the settings its file gives and no other (run).
    const beside = read.unread !== undefined ? [] : Object.keys(read.settings).filter((setting) => !Object.hasOwn(body.settings ?? {}, setting) && setting !== "executionOrder" && read.settings[setting] !== "" && read.settings[setting] != null);
    if (read.unread === undefined && !lost.length && !beside.length) return;
    // One n8n had not published when the plugins' part began, or that this run has unpublished since, is not published
    // now, and nothing is asked. One it had is unpublished, which the run's account then says: a trigger that answered
    // has stopped. A failure of that must not hide the refusal.
    let off = "it is loaded and not published";
    if (published) {
      const refused = await api(o.base, k, "POST", `/workflows/${id}/unpublish`, {}).then(() => undefined, (e) => (e instanceof Error ? e.message : String(e)));
      if (refused === undefined) unpublished.push({ name: body.name, why: read.unread !== undefined ? "what n8n holds of it could not be read back" : "n8n does not hold its settings as its file gives them" });
      else off = `it is loaded, and unpublishing it FAILED (${refused}): unpublish it in n8n`;
    }
    throw new Error(read.unread !== undefined
      ? `"${body.name}": what n8n holds of it could not be read back (${read.unread}), so its settings are not known to be its file's — ${off}`
      : `"${body.name}": n8n does not hold its settings as its file gives them (${[...lost, ...beside.map((setting) => `${setting}, which the file does not give`)].join(", ")}), so what n8n would keep of its runs is not what the rules read — ${off}${beside.length ? `; n8n keeps a setting a write leaves out: clear ${beside.join(", ")} in n8n where it lets you (one held as an empty value passes), or delete the workflow there, and run again` : ""}`);
  };
  const flowIds = new Map<string, string>();
  for (const { stem, text: raw } of ordered) {
    let text = raw;
    for (const [placeholder, id] of ids) text = text.replaceAll(`"${placeholder}"`, JSON.stringify(id));
    text = text.replace(REF_RE, (_, r: string) => JSON.stringify(flowIds.get(r)));
    const w = JSON.parse(text);
    const { id, replaced } = await load({ name: w.name, nodes: w.nodes, connections: w.connections, settings: w.settings } as { name: string });
    if (replaced) n.workflowsReplaced++; else n.workflowsCreated++;
    flowIds.set(stem, id);
  }
  const nodeIds = (text: string) => new Set<string>(((JSON.parse(text).nodes ?? []) as any[]).map((n) => n.id).filter(Boolean));
  const shares = (w: any, ids: Set<string>) => ((w.nodes ?? []) as any[]).some((n) => ids.has(n.id));
  const produced = new Set(ordered.map((f) => nameOf(f.text)));
  const unpublished: { name: string; why: string }[] = [];
  // What this run no longer produces is unloaded (review pass 1: an unset
  // optional key, or a pipeline taken out of the allowlist, left the old
  // workflow published). Two kinds: a workflow skipped for an unset optional
  // credential, and an instance of a per-pipeline template whose pipeline is
  // gone. Each is unpublished, so its endpoint, webhook and schedule stop, and
  // kept, with its history. A skipped optional credential is deleted, so its
  // old key leaves n8n's store.
  // A workflow is a template's only when its name fits AND it carries one of
  // the template's own node ids: an operator's hand-made "OB1 import — foo"
  // is not touched (review pass 2). Every page is read.
  const skippedByName = new Map(flows.filter((f) => skippedFlows.has(f.stem)).map((f) => [nameOf(f.text), nodeIds(f.text)] as const));
  const instanceMatchers = o.workflows.filter((f) => f.endsWith(PER_PIPELINE)).map((f) => { const text = readFileSync(f, "utf8"); return { re: instanceNamePattern(nameOf(text)), ids: nodeIds(text) }; });
  for (const w of await listAll(o.base, k, "/workflows")) {
    if (produced.has(w.name) || w.active === false) continue;
    const skipped = skippedByName.get(w.name);
    const asSkipped = skipped !== undefined && shares(w, skipped);
    const ours = asSkipped || instanceMatchers.some((m) => m.re.test(w.name) && shares(w, m.ids));
    if (!ours) continue;
    // /unpublish, not the deprecated /deactivate; both take workflow:deactivate, the scope n8n offers keys (review pass 2).
    await api(o.base, k, "POST", `/workflows/${w.id}/unpublish`, {});
    // Said by kind (review pass 4: "no template produces it" was said of a workflow whose credential's value was unset).
    unpublished.push({ name: w.name, why: asSkipped ? "its template was skipped this run (above)" : "its pipeline is not in pipelines.json" });
  }
  const deletedCreds: { name: string; why: string }[] = [];
  const drop = async (name: string, why: string) => {
    const id = existing.get(name);
    if (!id) return;
    await api(o.base, k, "DELETE", `/credentials/${id}`);
    deletedCreds.push({ name, why });
  };
  for (const name of skippedCredNames) await drop(name, "its value is unset");

  // ── The plugins' part (SMD-5502), whole and last: everything above is done as it was before plugins' workflows
  // loaded here, whatever becomes of what follows. Its steps: n8n's workflows are listed; the credentials are made;
  // what a run no longer loads is unpublished; the workflows are loaded, each on its own; the credentials no longer
  // made are deleted. A step that fails does not end the run where it stands: the failure is kept and the steps that
  // do not rest on it go on, so one workflow n8n will not unpublish, or one it will not load, strands no other. The
  // run then fails at its end, naming each failure, with an account of what it unloaded.
  const loadedPlugins = [...new Set(plan.flows.map((f) => f.plugin))];
  const pluginState = new Map((o.plugins ?? []).map((p) => [p.plugin, p]));
  const whyGone = (plugin: string) => (loadedPlugins.includes(plugin) ? "no workflow file of its plugin gives that name now"
    : !pluginState.has(plugin) ? "its plugin is no plugin of this checkout"
    : pluginState.get(plugin)?.enabled ? "its plugin has no workflow file now" : "its plugin is not in OB1_PLUGINS");
  const failures: string[] = [];
  const told = (e: unknown) => (e instanceof Error ? e.message : String(e));
  // Every credential n8n held under a name provisioning gives plugin workflows' credentials, by n8n's id, with its
  // plugin (null: the trigger key's, which is every plugin's). n8n lets two credentials share a name, so each id is
  // kept: a workflow on either is told, and the one this run does not write is deleted with the rest. Only where the
  // caller gave `plugins`: with it left out a run tells no credential as a plugin's and has no plugin's file, so it
  // unpublishes no plugin's workflow and deletes no plugin's credential.
  const pluginCredentials = new Map<string, { name: string; plugin: string | null }>();
  if (o.plugins) for (const c of heldCredentials) {
    const plugin = c.name === TRIGGER_CREDENTIAL_NAME ? null : pluginOfCredential(String(c.name));
    if (plugin !== undefined) pluginCredentials.set(c.id as string, { name: c.name as string, plugin });
  }
  // n8n's workflows, asked for only where there is something to tell a plugin's by: a credential n8n held for plugin
  // workflows, a file of a plugin not loaded, or one to load. Where the listing fails, nothing of this part is done.
  let listed = true;
  const inN8n: any[] = pluginCredentials.size || plan.known.length || plan.flows.length
    ? await listAll(o.base, k, "/workflows").catch((e) => { listed = false; failures.push(`n8n's workflows could not be listed, so no plugin's workflow was unloaded or loaded: ${told(e)}`); return []; })
    : [];
  // The plugins' credentials, and for each plugin the ids its own workflows may name: the trigger key's, its own run
  // key's and its own outside ones. A plugin's workflow has its credentials put in place from its own plugin's map
  // alone, before any is written. A credential n8n refuses leaves no workflow loaded, and none of a loaded plugin's
  // that was serving unpublished: the credentials come before the unpublishing, whose comments say what it leaves.
  let pluginBodies: ReturnType<typeof placeCredentials>[] = [];
  if (listed && plan.flows.length) {
    try {
      const pluginRefs = new Map<string, Map<string, { id: string; name: string }>>(loadedPlugins.map((p) => [p, new Map()]));
      for (const { plugin, ref, c } of plan.credentials) {
        const id = await upsert(c);
        for (const p of plugin === null ? loadedPlugins : [plugin]) pluginRefs.get(p)?.set(ref, { id, name: c.name });
      }
      pluginBodies = plan.flows.map((f) => placeCredentials(f, pluginRefs.get(f.plugin)));
    } catch (e) {
      failures.push(`the plugins' credentials could not be made and put in place, so none of their ${plan.flows.length} workflow(s) was loaded: ${told(e)}`);
    }
  }
  const credentialsFailed = listed && plan.flows.length > 0 && !pluginBodies.length;
  // A workflow's nodes as the listing gives them: those last saved and its published version's beside them
  // (`activeVersion.nodes`, which 2.40.6's listing gives: run). The two differ after an edit saved in n8n's editor
  // and not published, and after a write n8n refused for a held path, which changes the saved nodes alone; it is
  // the published version that answers a trigger and sends a credential. So what a workflow serves, its path and
  // the credentials it names, is read from its published version, and from the saved nodes where the listing gives
  // none: a workflow not published, or a listing without them. A node id, the other thing a workflow is told by, is
  // read from the saved nodes (`shares`).
  const servedNodes = (w: any): any[] => (Array.isArray(w?.activeVersion?.nodes) ? w.activeVersion.nodes : Array.isArray(w?.nodes) ? w.nodes : []);
  const servedPath = (w: any) => triggerPath({ nodes: servedNodes(w) });
  const credentialPlugins = (w: any) => servedNodes(w).flatMap((node) => Object.values(node?.credentials ?? {}) as any[]).map((c) => pluginCredentials.get(c?.id)?.plugin).filter((p) => p !== undefined);
  const unpublish = (w: { id: string; name: string }) => api(o.base, k, "POST", `/workflows/${w.id}/unpublish`, {}).then(() => true, (e) => { failures.push(`"${w.name}" could not be unpublished: ${told(e)}`); return false; });
  // The workflow each load is to replace, by n8n's id (null: none, it is made): the plugin's own from an earlier
  // run, and no other. Of those n8n holds under the name and has not archived, it is one that names a credential of
  // the file's own plugin, or one that carries a node id of the file, as a workflow of a plugin not loaded is told:
  // the id finds it again once its credentials are gone, as they are after its plugin was turned off and on. The
  // trigger key's credential is no sign of it: every plugin's workflow names it, and so may an operator's. Of two,
  // the one with both signs, then the one with the credential, then the published one. Where n8n holds workflows of
  // the name and none shows either sign, they are an operator's: none is replaced or unpublished, the file is not
  // loaded, and the run fails at its end naming the clash (decided by the maintainer, 2026-12-29: SMD-5708). What
  // becomes of another of the name beside the plugin's own is said in the loop below. What an archived workflow
  // answers to a write was not measured; one is not taken here, nor counted in a clash.
  const heldAs = new Map<string, string | null>();
  const fileIdsOf = new Map<string, Set<string>>();
  const clashes = new Map<string, { count: number; plugin: string; ids: Set<string> }>();
  for (const f of plan.flows) {
    const fileIds = new Set<string>(((f.workflow.nodes ?? []) as any[]).map((node) => node?.id).filter((id) => typeof id === "string" && id !== ""));
    fileIdsOf.set(f.workflow.name as string, fileIds);
    const sure = (w: any) => {
      const signs = (credentialPlugins(w).includes(f.plugin) ? 2 : 0) + (shares(w, fileIds) ? 1 : 0);
      return signs ? signs * 2 + (w.active !== false ? 1 : 0) : 0;
    };
    const ofName = inN8n.filter((w) => w.name === f.workflow.name && w.isArchived !== true);
    const own = ofName.filter((w) => sure(w) > 0).reduce<any>((best, w) => (best === undefined || sure(w) > sure(best) ? w : best), undefined);
    heldAs.set(f.workflow.name as string, (own?.id as string | undefined) ?? null);
    if (own === undefined && ofName.length) clashes.set(f.workflow.name as string, { count: ofName.length, plugin: f.plugin, ids: fileIds });
  }
  // Those of them n8n had published when this part began, and those unpublished ahead of their load for a path.
  const publishedBefore = new Set<string>();
  const moved = new Set<string>();
  const pathToLoad = new Map(plan.flows.map((f) => [f.workflow.name as string, triggerPath(f.workflow)]));
  // A plugin's workflows this run does not produce are unpublished, so their triggers stop answering, and kept. A
  // workflow in n8n is told as a plugin's in either of two ways:
  // - a node of it names a credential n8n held for plugin workflows when this run began: a plugin's own
  //   (pluginOfCredential), which every plugin workflow's fetch names (rule 3), or the trigger key's. That needs no
  //   file, so it tells a workflow renamed in its file, one whose file has left the checkout or whose plugin's
  //   directory is gone, and one made by hand around one of those credentials, which this run does not load either
  //   (under a template's name too, where the template's own load has not taken it for the template's);
  // - it has the name a file of the checkout gives a workflow of a plugin this run does not load, and carries a node
  //   id of that file, as a template's workflow is told: that tells one whose credentials were deleted by hand, and
  //   leaves an operator's own workflow that only shares the name, and a template's.
  // Of the workflows under the name of one this run loads, the one it replaces stays; where it replaces none of
  // them, a clash, none is touched.
  // They go before the plugins' workflows load: n8n serves a trigger's path from one workflow, and refuses a write
  // or a publish that would put a second on it (409, measured on 2.40.6), and a renamed workflow's old self holds
  // its path. So does a workflow about to be replaced whose path changes: it is unpublished ahead of its load, so two
  // that trade paths, or one that takes a path another is leaving, each find the path free. Only where its load
  // will be tried: with the credentials not made, a workflow under a loaded name is left as it is.
  for (const w of inN8n) {
    if (heldAs.has(w.name)) {
      if (!pluginBodies.length || w.active === false || clashes.has(w.name)) continue;
      if (heldAs.get(w.name) !== w.id) {
        // Another of the name beside the plugin's own. One that carries a node id of the file, or names a credential
        // held for plugin workflows (the trigger key's too), is an old copy of it or was made around the credential:
        // it is unpublished, as such a workflow is under any name. One that shows neither is an operator's own, and
        // is not touched.
        if (!credentialPlugins(w).length && !shares(w, fileIdsOf.get(w.name) ?? new Set())) continue;
        if (await unpublish(w)) unpublished.push({ name: w.name, why: "it is a second workflow of that name that shows as a plugin's, and not the one this run loads the file into" });
        continue;
      }
      publishedBefore.add(w.name);
      if (servedPath(w) !== pathToLoad.get(w.name) && await unpublish(w)) moved.add(w.name);
      continue;
    }
    if (w.active === false) continue;
    const named = credentialPlugins(w);
    const plugin = named.find((p): p is string => p !== null) ?? (produced.has(w.name) ? undefined : plan.known.find((kn) => kn.name === w.name && shares(w, kn.nodeIds))?.plugin);
    if (plugin === undefined && named.length === 0) continue;
    // With the credentials not made, nothing of a loaded plugin's loads: the old self of a workflow its file has
    // renamed is left serving, as a workflow under a loaded name is. What is no loaded plugin's is unpublished still.
    if (credentialsFailed && plugin !== undefined && loadedPlugins.includes(plugin)) continue;
    // The old self of a workflow renamed to a name that clashes is left serving too: the file it would be replaced
    // from is not loaded until the clash is settled.
    if (plugin !== undefined && [...clashes.values()].some((clash) => clash.plugin === plugin && shares(w, clash.ids))) continue;
    if (await unpublish(w)) unpublished.push({ name: w.name, why: plugin === undefined ? "it names the trigger key's credential, and is no workflow this run loads" : whyGone(plugin) });
  }
  // Each workflow on its own, so that one n8n refuses, or whose settings it does not hold, keeps no other from
  // loading, or from being unpublished where n8n lost its settings too. Two things are said beside a failure where
  // they hold. A write or a publish refused with 409 is the held path of the comment above, another published
  // workflow's: one this run could not unpublish, or one it cannot tell as a plugin's. And a publish that fails on a
  // workflow n8n had published and this run did not unpublish leaves it published, with what this run wrote: the
  // write had applied already (settingsKept's comment), so the publish that failed was not what made it so.
  const byName = (body: { name: string }, e: unknown) => (told(e).startsWith(`"${body.name}": `) ? told(e) : `"${body.name}": ${told(e)}`);
  // The published workflows the listing showed on the path a file gives.
  const holdersOf = (name: string) => {
    const on = inN8n.filter((w) => w.active !== false && servedPath(w) === pathToLoad.get(name)).map((w) => JSON.stringify(String(w.name)));
    return on.length ? `, ${pathToLoad.get(name)}, which the listing showed ${[...new Set(on)].join(", ")} on` : "";
  };
  const pathHeld = (e: unknown) => /^(PUT|POST) \/api\/v1\/workflows\/[^/ ]+(\/publish)? → 409\b/.test(told(e));
  const publishFailed = (e: unknown) => /^POST \/api\/v1\/workflows\/[^/ ]+\/publish → /.test(told(e));
  const reloaded = new Set<string>();
  for (const body of pluginBodies) {
    const clash = clashes.get(body.name)?.count;
    if (clash !== undefined) {
      const one = clash === 1;
      failures.push(`"${body.name}": n8n holds ${one ? "a workflow" : `${clash} workflows`} of that name, and ${one ? "it does not show" : "none shows"} as this plugin's own from an earlier run (${one ? "it names no credential of the plugin's and carries no node id of the file" : "none names a credential of the plugin's or carries a node id of the file"}) — nothing of ${one ? "it" : "them"} is changed and the file is not loaded: rename, archive or delete ${one ? "it" : "them"} in n8n, or give the file's workflow another name`);
      continue;
    }
    const serving = publishedBefore.has(body.name) && !moved.has(body.name);
    try {
      if ((await load(body, settingsKept(body, serving), heldAs.get(body.name) ?? null)).replaced) n.pluginReplaced++; else n.pluginCreated++;
      reloaded.add(body.name);
    } catch (e) {
      failures.push(`${byName(body, e)}${pathHeld(e) ? ` — n8n answers 409 where another workflow holds the trigger's path${holdersOf(body.name)}: one this run could not unpublish, or one it does not load, which is to be unpublished in n8n` : ""}${serving && publishFailed(e) ? " — it was published before this run and is still, with what this run wrote: n8n applies a write with no publish" : ""}`);
    }
  }
  for (const name of moved) if (!reloaded.has(name)) unpublished.push({ name, why: "its trigger's path changes, and it was not published again" });
  // Last, the credentials this run does not write leave n8n's store, each with its key: every one n8n held under a
  // name provisioning gives a plugin's, with the trigger key's when no plugin's workflow loads at all, and the other
  // of two under one name (the one written is the last n8n lists: on 2.40.6 the oldest, in the one listing read). They are told by name alone, so one whose plugin
  // has left the checkout goes too. Only where nothing above failed: a workflow n8n would not unpublish, or whose
  // replacement did not load, may still name one, and a published workflow must not be left naming a credential this
  // run deleted. The next run with no failure before this step deletes them. A delete n8n refuses is kept as the
  // other failures are, and the deletes after it are made.
  const deletionsHeld = failures.length > 0;
  if (!deletionsHeld) {
    const made = new Set(plan.credentials.map(({ c }) => c.name));
    for (const [id, { name, plugin }] of pluginCredentials) {
      if (made.has(name) && existing.get(name) === id) continue;
      const why = made.has(name) ? "n8n held two credentials of that name, and this run writes the other"
        : plugin === null ? "no plugin's workflow is loaded"
        : loadedPlugins.includes(plugin) ? "its plugin declares it no longer" : whyGone(plugin);
      await api(o.base, k, "DELETE", `/credentials/${id}`).then(() => { deletedCreds.push({ name, why }); }, (e) => { failures.push(`credential "${name}" could not be deleted: ${told(e)}`); });
    }
  }
  // The inherited tag's keys: named, so a moved file's leftovers are not
  // silent, and revoked with --adopt. A copy of a file still in use must NOT
  // adopt: that would revoke the original's key. The file has its own tag from
  // this run on, so no later run says this: a run that fails in the plugins'
  // part says it with its failures, and where this step fails too, that is
  // said beside them, not in their place.
  const inheritedNote: string[] = [];
  if (inheritedTag) {
    try {
      const session = { ...JSON_HEADERS, cookie: await ownerSession(o.base, o.env) };
      const live = (await listKeys(o.base, session)).filter((l) => mine(l.label, inheritedTag));
      if (o.adopt) for (const l of live) await call(o.base, `/rest/api-keys/${l.id}`, { method: "DELETE", headers: session }, "revoke key");
      inheritedNote.push(o.adopt
        ? `adopted tag ${inheritedTag} (made for another path or machine): ${live.length} of its keys revoked`
        : `this file carried tag ${inheritedTag}, made for another path or machine, and now has its own; ${live.length} key(s) under the old tag still live — if this file was moved rather than copied, run again with --adopt to revoke them`);
    } catch (e) {
      if (!failures.length) throw e;
      inheritedNote.push(`this file carried tag ${inheritedTag}, made for another path or machine, and now has its own; the keys under the old tag could not be ${o.adopt ? "revoked" : "counted"} (${told(e)})`);
    }
  }
  // A run that fails here has done the rest, and says what: the lines a run that ends well gives of what it unloaded
  // (less a pointer to lines the failure does not carry), and the note on an inherited tag.
  const unloaded = [...unpublished.map(({ name, why }) => `unpublished "${name}": ${why}`), ...deletedCreds.map(({ name, why }) => `deleted credential "${name}": ${why}`)];
  if (failures.length) throw new Error(`the plugins' part of the run did not finish, ${failures.length} failure(s) — ${failures.join("; ")} — the rest of the run was done${unloaded.length ? `: ${unloaded.map((line) => line.replace(/ \(above\)$/, "")).join("; ")}` : ", and unloaded nothing"}${deletionsHeld ? "; no plugin's credential was deleted, as a workflow still published may name one: a run with no failure before that step deletes those no longer needed" : ""}${inheritedNote.length ? `; and ${inheritedNote.join("; ")}` : ""}`);
  const expires = key.expiresAt ? new Date(key.expiresAt * 1000).toISOString().slice(0, 10) : "never";
  return {
    key,
    steps: [
      `${key.minted ? "API key minted through the internal /rest endpoints" : "API key reused"} (expires ${expires}; ${key.revoked} earlier revoked)`,
      ...inheritedNote,
      `credentials: ${n.created} created, ${n.patched} patched${skippedCreds.size ? `, ${skippedCreds.size} optional skipped` : ""}`,
      // Each by name, with the value it lacks (review pass 5: only counted).
      ...[...skippedCreds.values()].map((why) => `skipped ${why}`),
      `workflows: ${n.workflowsCreated} created, ${n.workflowsReplaced} replaced, ${ordered.length} published`,
      ...(pluginBodies.length ? [`plugin workflows: ${n.pluginCreated} created, ${n.pluginReplaced} replaced, ${pluginBodies.length} published, of ${loadedPlugins.join(", ")}`] : []),
      ...[...skippedFlows].map(([stem, why]) => `skipped workflow ${stem}: it ${why}`),
      ...unpublished.map(({ name, why }) => `unpublished "${name}": ${why}`),
      ...(o.workflows.some((f) => f.endsWith(PER_PIPELINE)) && !(o.pipelines ?? []).length ? ["import template: no pipelines in pipelines.json yet, so no import is loaded"] : []),
      ...deletedCreds.map(({ name, why }) => `deleted credential "${name}": ${why}`),
    ],
  };
}

/** Every page of a public-API listing: n8n answers `nextCursor` while there is more (review pass 2: one page of 250 was read). */
async function listAll(base: string, key: string, path: string): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  do {
    const page = await api(base, key, "GET", `${path}?limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    out.push(...(page.data as any[]));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

/** Wait for n8n's readiness (the database migrated, the server up), not /healthz, which answers while n8n is still starting. */
export async function waitReady(base: string, timeoutMs = 180_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if ((await n8nFetch(`${base}/healthz/readiness`).catch(() => null))?.ok) return;
    await Bun.sleep(2_000);
  }
  throw new Error(`n8n at ${shownUrl(base)} was not ready after ${timeoutMs / 1000}s — is the profile up? (compose --profile orchestration ps)`);
}

/**
 * A fake n8n for the self-check: the endpoints provisioning calls, with keys
 * as JWT-shaped strings whose `exp` it chooses, and a switch per failure. It
 * holds state: the keys it holds, the sign-ins it saw, and the scopes it was last asked for.
 */
function fakeN8n() {
  const s = {
    keys: new Map<string, { raw: string; label: string; scopes: string[] }>(), logins: 0, probeStatus: 0, loginStatus: 200, mintStatus: 200, next: 1,
    // The workflows it was given, by the id it answered, and the credentials' names.
    workflows: new Map<string, any>(), credentials: [] as string[],
    // What it holds, as n8n would list it: credentials by id, the published workflows, and what a run unloaded.
    creds: new Map<string, string>(), active: new Set<string>(), unpublished: [] as string[], deletedCreds: [] as string[],
    // Each credential as it was last given, by name, and each publish and unpublish in the order they came.
    credBodies: new Map<string, any>(), events: [] as string[],
    // A setting this n8n does not keep of a workflow ("*": none of them), as a later n8n might rename one, and one it
    // gives back changed, to the value given.
    forgets: "", alters: "", altersTo: "all" as unknown,
    // A credential (by name, or every one: "*") whose create or patch n8n refuses, the answer quoting the body sent: what
    // an error must not then carry on. And how many times the whole list of workflows was asked for.
    credentialRefuses: "", listings: 0,
    // The path each published workflow answers on, as n8n holds it until the workflow is written, published again or
    // unpublished: a second workflow put on one is refused (the write's comment, below). And the switches: a
    // workflow, by name, whose publish n8n refuses; every unpublish refused, or one workflow's by name; every read of
    // one workflow refused; every listing of the workflows after so many (`listings` counts them); a credential, by
    // name, whose delete n8n refuses.
    paths: new Map<string, string>(), publishRefused: "", unpublishFails: false, unpublishRefused: "", readFails: false,
    listingFailsAfter: Infinity, credentialDeleteRefuses: "",
    // Each published workflow's nodes as they were when it was published or last written while published, which an
    // editor's save does not change, and whether the listing gives them beside the saved ones (`activeVersion`):
    // 2.40.6's does (run), and one case, the trade of paths, runs against a listing that does not too. How many
    // times a workflow was asked for by its name. And a sign-in refused after so many (`logins` counts them).
    published: new Map<string, any[]>(), listsPublished: true, nameQueries: 0, loginFailsAfter: Infinity,
    // How many reads of one workflow are refused before one is answered, and the status a refused read answers with.
    readFailsTimes: 0, readFailsStatus: 503,
    // The owner the fake knows: sign-in checks both, as n8n does.
    email: DEFAULT_OWNER_EMAIL, password: "Ob1-pw-1", cookie: `n8n-auth=${randomBytes(8).toString("hex")}`, lastScopes: [] as string[],
    // Each request's Authorization, as a front before n8n would read it (SMD-2894).
    authorizations: [] as (string | null)[],
    jwt: (exp: number | null) => `h.${Buffer.from(JSON.stringify(exp === null ? { sub: "o" } : { sub: "o", exp })).toString("base64url")}.s${s.next++}`,
    add(label: string, exp: number | null, scopes: string[] = SCOPES) { const id = `k${s.next}`; const raw = s.jwt(exp); s.keys.set(id, { raw, label, scopes }); return { id, raw }; },
  };
  const valid = (raw: string | null) => [...s.keys.values()].some((k) => k.raw === raw);
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const j = (b: unknown, status = 200) => Response.json(b, { status });
      s.authorizations.push(req.headers.get("authorization"));
      if (u.pathname === "/healthz/readiness") return j({ status: "ok" });
      if (u.pathname === "/rest/login") {
        s.logins++;
        if (s.logins > s.loginFailsAfter) return new Response("slow down", { status: 429 });
        if (s.loginStatus !== 200) return new Response("no", { status: s.loginStatus });
        const b = await req.json() as any;
        if (b.emailOrLdapLoginId !== s.email || b.password !== s.password) return new Response("Wrong username or password", { status: 401 });
        return new Response("{}", { headers: { "set-cookie": `${s.cookie}; Path=/` } });
      }
      // The internal endpoints take the session, never a key.
      if (u.pathname.startsWith("/rest/api-keys") && req.headers.get("cookie") !== s.cookie) return new Response("unauthorized", { status: 401 });
      if (u.pathname === "/rest/api-keys" && req.method === "POST") {
        if (s.mintStatus !== 200) return new Response("mint refused", { status: s.mintStatus });
        const b = await req.json() as any; s.lastScopes = b.scopes; const { id, raw } = s.add(b.label, b.expiresAt, b.scopes);
        return j({ data: { id, rawApiKey: raw } });
      }
      if (u.pathname === "/rest/api-keys") return j({ data: { items: [...s.keys].map(([id, k]) => ({ id, label: k.label })) } });
      if (u.pathname.startsWith("/rest/api-keys/") && req.method === "DELETE") { s.keys.delete(u.pathname.split("/").pop()!); return j({ data: { success: true } }); }
      if (u.pathname.startsWith("/api/v1/")) {
        if (s.probeStatus) return new Response("busy", { status: s.probeStatus });
        if (!valid(req.headers.get("x-n8n-api-key"))) return new Response("unauthorized", { status: 401 });
        const idIn = (prefix: string) => u.pathname.slice(prefix.length).split("/")[0];
        if (u.pathname.startsWith("/api/v1/credentials") && (req.method === "POST" || req.method === "PATCH")) {
          const text = await req.text(); const body = JSON.parse(text) as any;
          if (s.credentialRefuses === "*" || s.credentialRefuses === body.name) return new Response(`request/body is not what a credential is: ${text}`, { status: 400 });
          s.credBodies.set(body.name, body);
          if (req.method === "PATCH") return j({});
          s.credentials.push(body.name); const id = `c${s.next++}`; s.creds.set(id, body.name); return j({ id });
        }
        if (u.pathname === "/api/v1/credentials" && req.method === "GET") {
          const all = [...s.creds].map(([id, name]) => ({ id, name }));
          const from = Number(u.searchParams.get("cursor") ?? 0);
          return j({ data: all.slice(from, from + 3), nextCursor: from + 3 < all.length ? String(from + 3) : null });
        }
        if (u.pathname.startsWith("/api/v1/credentials/") && req.method === "DELETE" && s.creds.get(idIn("/api/v1/credentials/")) === s.credentialDeleteRefuses) return new Response("n8n will not", { status: 500 });
        if (u.pathname.startsWith("/api/v1/credentials/") && req.method === "DELETE") { const id = idIn("/api/v1/credentials/"); s.deletedCreds.push(s.creds.get(id) ?? id); s.creds.delete(id); return j({}); }
        if (u.pathname === "/api/v1/workflows" && req.method === "POST") { const id = `w${s.next++}`; s.workflows.set(id, await req.json()); return j({ id }); }
        if (u.pathname === "/api/v1/workflows" && req.method === "GET") {
          const name = u.searchParams.get("name");
          if (name === null && !u.searchParams.has("cursor") && u.searchParams.get("limit") === "250") s.listings++;
          if (name === null && s.listings > s.listingFailsAfter) return new Response("busy", { status: 503 });
          if (name !== null) s.nameQueries++;
          // As measured on 2.40.6: ?name= matches part of a name, and the listing is in order of n8n's ids.
          const all = [...s.workflows].filter(([, w]) => name === null || String(w.name).includes(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, w]) => ({ id, name: w.name, nodes: w.nodes, active: s.active.has(id), ...(w.isArchived ? { isArchived: true } : {}), ...(s.listsPublished && s.published.has(id) ? { activeVersion: { nodes: s.published.get(id) } } : {}) }));
          const from = Number(u.searchParams.get("cursor") ?? 0);
          return j({ data: all.slice(from, from + 3), nextCursor: from + 3 < all.length ? String(from + 3) : null });
        }
        if (u.pathname.startsWith("/api/v1/workflows/") && req.method === "GET") {
          const id = idIn("/api/v1/workflows/"); const w = s.workflows.get(id);
          if (!w) return new Response("no such workflow", { status: 404 });
          if (s.readFails || s.readFailsTimes-- > 0) return new Response("busy", { status: s.readFailsStatus });
          if (s.forgets === "*") { const { settings: _settings, ...rest } = w; return j({ id, ...rest, active: s.active.has(id) }); }
          return j({ id, ...w, active: s.active.has(id), settings: Object.fromEntries(Object.entries(w.settings ?? {}).filter(([setting]) => setting !== s.forgets).map(([setting, value]) => [setting, setting === s.alters ? s.altersTo : value])) });
        }
        if (u.pathname.startsWith("/api/v1/workflows/") && req.method === "PUT") {
          // As measured on 2.40.6: a setting the write leaves out keeps its value; a write to a published workflow
          // takes effect with no publish; one that would put it on a path another published workflow holds is
          // refused, 409, as a publish is, with the saved nodes changed and the published version left. A write to
          // one not published changes the saved nodes alone.
          const id = idIn("/api/v1/workflows/"); const body = await req.json() as any; const at = triggerPath(body);
          body.settings = { ...(s.workflows.get(id)?.settings ?? {}), ...(body.settings ?? {}) };
          s.workflows.set(id, body);
          if (!s.active.has(id)) return j({});
          if (at !== undefined && [...s.paths].some(([other, held]) => other !== id && held === at)) return j({ message: "There is a conflict with one of the webhooks." }, 409);
          if (at !== undefined) s.paths.set(id, at); else s.paths.delete(id);
          s.published.set(id, JSON.parse(JSON.stringify(body.nodes ?? [])));
          return j({});
        }
        if (u.pathname.endsWith("/publish")) {
          const id = idIn("/api/v1/workflows/"); const w = s.workflows.get(id); const at = triggerPath(w);
          if (w?.name === s.publishRefused) return new Response("n8n will not", { status: 500 });
          if (at !== undefined && [...s.paths].some(([other, held]) => other !== id && held === at)) return j({ message: "There is a conflict with one of the webhooks." }, 409);
          s.active.add(id); if (at !== undefined) s.paths.set(id, at); s.published.set(id, JSON.parse(JSON.stringify(w?.nodes ?? []))); s.events.push(`publish ${w?.name ?? id}`); return j({});
        }
        if (u.pathname.endsWith("/unpublish")) {
          if (s.unpublishFails || s.workflows.get(idIn("/api/v1/workflows/"))?.name === s.unpublishRefused) return new Response("n8n will not", { status: 500 });
          const id = idIn("/api/v1/workflows/"); s.active.delete(id); s.paths.delete(id); s.published.delete(id); s.unpublished.push(s.workflows.get(id)?.name ?? id); s.events.push(`unpublish ${s.workflows.get(id)?.name ?? id}`); return j({});
        }
        return new Response("the fake n8n has no such call", { status: 404 });
      }
      return new Response("not here", { status: 404 });
    },
  });
  return { s, base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/**
 * `--self-check`, with no real n8n and no network. It covers:
 * - the brain-key rule;
 * - the renderer's escaping and missing names;
 * - the expiry reader;
 * - the env writer's replace, append, quoting and modes;
 * - `--init`;
 * - every shipped template's credential ids, the profile's and the kit's;
 * - compose's owner block and entrypoint guard;
 * - a symlinked env file written through, and fingerprinted as its target;
 * - the key decisions against a fake n8n that checks the owner's email,
 *   password and session:
 *   - reuse, renewal, a refused key, a busy n8n, rotation, exact scopes;
 *   - the sweep of a key a failed run left, a stored id n8n does not list, a
 *     key and id naming two keys;
 *   - a copied file and a moved one (with and without --adopt);
 *   - a mint whose env write fails;
 *   - a rate-limited sign-in, a custom email, and an over-long password;
 * - a plugin's workflows (SMD-5502), from a scratch checkout of plugins
 *   against the same fake:
 *   - what pluginsIn and runKeysOf read and refuse;
 *   - a workflow that keeps the rules loaded, each credential's body and each
 *     node's credential checked, and each refusal with nothing written;
 *   - the two pins, each refused for the other, and the keys' refusals, none
 *     of which holds a key;
 *   - unloading in each of its cases, and what it leaves alone;
 *   - a setting n8n loses, changes or holds beside the file's;
 *   - trades of trigger paths, and two credentials of one name;
 *   - which workflow of a name a load replaces: the plugin's own, told by a
 *     credential or a node id, with a second that shows as a plugin's
 *     unpublished, an operator's left alone, and a clash named;
 *   - a failure at each step, and what a failed run's message says;
 *   - the rules module's planted cases that change no fact, put to
 *     planPluginWorkflows one by one.
 */
async function selfCheckIn(scratch: string): Promise<number> {
  const fails: string[] = [];
  const expect = (what: string, ok: boolean) => { if (!ok) fails.push(what); };
  const throws = (fn: () => unknown, re: RegExp) => { try { fn(); return false; } catch (e) { return re.test(String((e as Error).message)); } };
  const rejects = async (fn: () => Promise<unknown>, re: RegExp) => { try { await fn(); return false; } catch (e) { return re.test(String((e as Error).message)); } };

  const cap = "c".repeat(64), rd = "r".repeat(64), wr = "w".repeat(64), legacy = "l".repeat(64);
  const env = { MCP_ACCESS_KEYS: `n8n:capture:${hashKey(cap)},eval:read:${hashKey(rd)},laptop:write:${hashKey(wr)}`, MCP_ACCESS_KEY: legacy };
  const pin = { allowedHttpRequestDomains: "domains", allowedDomains: BRAIN_HOST };
  const brain = (value: string, brainScope?: string, type = "httpHeaderAuth") => ({ name: "b", type, brainScope, data: { name: "X-Brain-Key", value, ...pin } });
  expect("a capture key in a capture credential passes", !throws(() => checkBrainKey(brain(cap, "capture"), env), /./));
  expect("a read key in a read credential passes", !throws(() => checkBrainKey(brain(rd, "read"), env), /./));
  expect("a write key is refused", throws(() => checkBrainKey(brain(wr, "capture"), env), /WRITE-scope/));
  expect("the legacy MCP_ACCESS_KEY is refused as write", throws(() => checkBrainKey(brain(legacy, "capture"), env), /WRITE-scope/));
  expect("a read key in a capture credential is refused", throws(() => checkBrainKey(brain(rd, "capture"), env), /declares brainScope capture and holds eval, a read-scope key/));
  expect("a brain key in a credential that declares no brainScope is refused", throws(() => checkBrainKey(brain(cap), env), /declares no brainScope/));
  expect("a brain key under another type or field name is still seen", throws(() => checkBrainKey({ name: "q", type: "httpQueryAuth", data: { name: "key", value: wr } }, env), /WRITE-scope/));
  expect("a declared brain credential with an unlisted key is refused", throws(() => checkBrainKey(brain("u".repeat(64), "capture"), env), /not in MCP_ACCESS_KEYS/));
  // SMD-2295: the pin to the REST core's host, and nothing else.
  const pinned = (data: Record<string, unknown>) => ({ name: "p", type: "httpHeaderAuth", brainScope: "capture", data: { name: "x-brain-key", value: cap, ...data } });
  expect("a brain credential pinned to api passes", !throws(() => checkBrainKey(pinned(pin), env), /./));
  expect("an unpinned brain credential is refused", throws(() => checkBrainKey(pinned({}), env), /pinned to the REST core's host alone/));
  expect("a brain credential allowed every domain is refused", throws(() => checkBrainKey(pinned({ allowedHttpRequestDomains: "all", allowedDomains: BRAIN_HOST }), env), /allowedHttpRequestDomains "all"/));
  expect("a brain credential pinned to another host is refused", throws(() => checkBrainKey(pinned({ ...pin, allowedDomains: "server" }), env), /allowedDomains "server"\)/));
  expect("a brain credential pinned to api and another host is refused", throws(() => checkBrainKey(pinned({ ...pin, allowedDomains: "api,api.linear.app" }), env), /allowedDomains "api,api\.linear\.app"\)/));
  expect("a credential that declares no brain scope may be pinned to another host (the runner's shape)", !throws(() => checkBrainKey({ name: "v", type: "httpHeaderAuth", data: { name: "x-runner-key", value: "anything", allowedHttpRequestDomains: "domains", allowedDomains: "orchestration-runner" } }, env), /./));
  expect("a credential holding no brain key and declaring none passes", !throws(() => checkBrainKey({ name: "x", type: "httpHeaderAuth", data: { name: "x-n8n-key", value: "anything" } }, env), /./));
  expect("a key as `Bearer <key>` is seen", throws(() => checkBrainKey({ name: "a", type: "httpHeaderAuth", data: { name: "Authorization", value: `Bearer ${wr}` } }, env), /WRITE-scope/));
  expect("a key in a URL's ?key= is seen", throws(() => checkBrainKey({ name: "u", type: "httpQueryAuth", data: { url: `http://host.example/path?key=${wr}&x=1` } }, env), /WRITE-scope/));
  expect("a key nested under another field is seen", throws(() => checkBrainKey({ name: "n", type: "custom", data: { outer: { inner: [cap] } } }, env), /declares no brainScope/));
  // A forwarder (SMD-2284): refused whatever the template declares — the only guard when it declares forward itself.
  const fwd = "f".repeat(64);
  const fwdEnv = { ...env, MCP_ACCESS_KEYS: `${env.MCP_ACCESS_KEYS},mcp-forwarder:forward:${hashKey(fwd)}` };
  for (const declared of [undefined, "capture", "read"]) {
    expect(`a forwarder key is refused by name (brainScope ${declared ?? "none"})`, throws(() => checkBrainKey(brain(fwd, declared), fwdEnv), /FORWARD-scope/));
  }
  for (const service of ["run", "coordinate"]) {
    const raw = (service === "run" ? "u" : "o").repeat(64);
    const serviceEnv = { ...env, MCP_ACCESS_KEYS: `${env.MCP_ACCESS_KEYS},the-${service}:${service}:${hashKey(raw)}` };
    for (const declared of [undefined, "capture", "read"]) {
      expect(`a ${service} key is refused by name (brainScope ${declared ?? "none"})`, throws(() => checkBrainKey(brain(raw, declared), serviceEnv), new RegExp(`${service.toUpperCase()}-scope`)));
    }
  }
  for (const declared of ["forward", "write", "run", "coordinate"]) {
    expect(`a credential declaring brainScope ${declared} is refused up front`, throws(() => checkBrainKey(brain(cap, declared), fwdEnv), new RegExp(`declares brainScope ${declared} — a workflow's brain credential is capture or read`)));
  }

  const tricky = 'a"b\\c\nd';
  expect("render escapes a value into JSON", JSON.parse(render('{"v":"${K}"}', { K: tricky }, "t")).v === tricky);
  expect("render refuses a name the env does not set", throws(() => render('"${MISSING}"', {}, "t"), /names MISSING/));
  const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
  expect("keyExpiry reads exp", keyExpiry(jwt({ exp: 1_900_000_000 })) === 1_900_000_000);
  expect("keyExpiry is null without exp, or for a non-JWT", keyExpiry(jwt({ sub: "x" })) === null && keyExpiry("not-a-jwt") === null);

  const file = join(scratch, "check.env");
  const fresh = join(scratch, "check.new.env");
  try {
    writeFileSync(file, "A=1\nN8N_API_KEY=old\nB=2\n", { mode: 0o640 });
    setEnvValue(file, "N8N_API_KEY", "new");
    setEnvValue(file, "C", "3");
    setEnvValue(file, "H", "$2b$10$abc");
    expect("setEnvValue replaces one line, appends others, quotes a `$` value, keeps the rest", readFileSync(file, "utf8") === "A=1\nB=2\nN8N_API_KEY=new\nC=3\nH='$2b$10$abc'\n");
    expect("setEnvValue keeps an existing file's mode", (statSync(file).mode & 0o777) === 0o640);
    expect("parseEnv reads the quoted value back literally", parseEnv(readFileSync(file, "utf8")).H === "$2b$10$abc");
    setEnvValue(fresh, "K", "v");
    expect("setEnvValue makes a new file 0600", (statSync(fresh).mode & 0o777) === 0o600);
    rmSync(fresh, { force: true });
    writeFileSync(fresh, "N8N_MCP_KEY=keep-me\n", { mode: 0o600 });
    const first = await initSecrets(fresh);
    const second = await initSecrets(fresh);
    const got = parseEnv(readFileSync(fresh, "utf8"));
    expect("--init writes what is missing and keeps what is set", first.join() === "N8N_ENCRYPTION_KEY,N8N_OWNER_PASSWORD,N8N_OWNER_PASSWORD_HASH,N8N_WEBHOOK_KEY,OB1_RUNNER_KEY,OB1_RUNNER_DB_PASSWORD" && got.N8N_MCP_KEY === "keep-me" && /^[0-9a-f]{64}$/.test(got.OB1_RUNNER_DB_PASSWORD ?? ""));
    expect("--init's hash is bcrypt and verifies the password", /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(got.N8N_OWNER_PASSWORD_HASH) && await Bun.password.verify(got.N8N_OWNER_PASSWORD, got.N8N_OWNER_PASSWORD_HASH));
    expect("--init a second time writes nothing", second.length === 0);
    setEnvValue(fresh, "N8N_OWNER_PASSWORD", "Ob1-changed-9");
    expect("--init re-derives a hash that no longer matches the password", (await initSecrets(fresh)).join() === "N8N_OWNER_PASSWORD_HASH");
    const good = parseEnv(readFileSync(fresh, "utf8")).N8N_OWNER_PASSWORD_HASH;
    writeFileSync(fresh, readFileSync(fresh, "utf8").replace(`N8N_OWNER_PASSWORD_HASH='${good}'`, `N8N_OWNER_PASSWORD_HASH="${good}"`), { mode: 0o600 });
    expect("--init rewrites a hash line compose would interpolate (double-quoted) single-quoted", (await initSecrets(fresh)).join() === "N8N_OWNER_PASSWORD_HASH" && singleQuoted(fresh, "N8N_OWNER_PASSWORD_HASH"));
    setEnvValue(fresh, "N8N_OWNER_PASSWORD", "Ob1-" + "é".repeat(40));
    expect("--init refuses a password over 72 bytes", await rejects(() => initSecrets(fresh), /over 72 bytes/));
    writeFileSync(fresh, `N8N_OWNER_PASSWORD_HASH='${good}'\nN8N_OWNER_PASSWORD_HASH=${good}\n`, { mode: 0o600 });
    expect("singleQuoted reads the last line, as parseEnv and compose do: a later bare hash is caught", !singleQuoted(fresh, "N8N_OWNER_PASSWORD_HASH"));
    writeFileSync(fresh, "export N8N_API_KEY=old\n", { mode: 0o600 });
    setEnvValues(fresh, { N8N_API_KEY: "new", N8N_API_KEY_ID: "k1" });
    expect("setEnvValues replaces an `export` line and writes several at once", readFileSync(fresh, "utf8") === "N8N_API_KEY=new\nN8N_API_KEY_ID=k1\n");
    expect("setEnvValue refuses a line break", throws(() => setEnvValue(fresh, "K", "a\nb"), /line break/));
    // A symlinked env file is written through, and stays a link; it fingerprints as its target (review pass 4).
    const link = `${fresh}.link`;
    try {
      writeFileSync(fresh, "A=1\n", { mode: 0o600 });
      symlinkSync(fresh, link);
      setEnvValue(link, "B", "2");
      expect("a symlinked env file stays a link, and its target gets the line", lstatSync(link).isSymbolicLink() && readFileSync(fresh, "utf8") === "A=1\nB=2\n");
      expect("a link fingerprints as the file it names", fileFingerprint(link) === fileFingerprint(fresh));
    } finally {
      rmSync(link, { force: true });
    }
  } finally {
    rmSync(file, { force: true });
    rmSync(fresh, { force: true });
  }

  // The compose service's owner block: without it a fresh n8n opens its owner
  // setup to whoever reaches the port first (review pass 2: a live mutant
  // with the block removed let a stranger claim the owner, and nothing in CI
  // noticed).
  const n8nService = (Bun.YAML.parse(readFileSync(join(HERE, "..", "compose.yaml"), "utf8")) as any)?.services?.n8n ?? {};
  const envBlock = n8nService.environment ?? {};
  expect("compose's n8n sets its owner from the environment", String(envBlock.N8N_INSTANCE_OWNER_MANAGED_BY_ENV) === "true"
    && envBlock.N8N_INSTANCE_OWNER_PASSWORD_HASH === "${N8N_OWNER_PASSWORD_HASH:-}"
    && String(envBlock.N8N_INSTANCE_OWNER_EMAIL).startsWith("${N8N_OWNER_EMAIL:-"));
  expect("compose's n8n entrypoint refuses a missing key or hash", /N8N_ENCRYPTION_KEY.*N8N_INSTANCE_OWNER_PASSWORD_HASH/s.test(JSON.stringify(n8nService.entrypoint ?? "")));

  // Every shipped template's credential ids: the profile's, and the kit's against both credential files.
  const idsOf = (f: string) => (JSON.parse(readFileSync(f, "utf8")) as any[]).map((c) => c.id as string);
  const profileIds = idsOf(PROFILE_CREDENTIALS);
  expect("credentials.template.json declares ids of 16 characters, each once", new Set(profileIds).size === profileIds.length && profileIds.every((id) => /^[A-Za-z0-9]{16}$/.test(id)));
  const KIT = join(HERE, "..", "..", "evals", "orchestration", "n8n");
  const kitIds = existsSync(join(KIT, "credentials.template.json")) ? idsOf(join(KIT, "credentials.template.json")) : [];
  const declaredIds = new Set([...profileIds, ...kitIds]);
  // The profile's capture key, and the kit's read key where the kit is in the tree.
  const credentialFiles = [PROFILE_CREDENTIALS, join(KIT, "credentials.template.json")].filter(existsSync);
  const brainCredentials = credentialFiles.map((f) => (JSON.parse(readFileSync(f, "utf8")) as any[]).filter((c) => c.brainScope !== undefined));
  expect("every shipped brain credential (the profile's capture key, the kit's read key) is pinned to the REST core's host", brainCredentials.every((inFile) => inFile.length > 0 && inFile.every((c) => brainPinProblem(c) === undefined)));
  const shipped = [...templatesIn(PROFILE_TEMPLATES), ...templatesIn(KIT).filter((f) => !f.endsWith("credentials.template.json"))];
  expect("the profile ships its templates: the act tool's two and the import template", ["act-mcp.json", "act-linear-file-issue.json", `import${PER_PIPELINE}`, `import-on-demand${PER_PIPELINE}`].every((t) => shipped.some((f) => f.endsWith(`/${t}`))));
  for (const t of shipped) for (const p of undeclaredCredentials(JSON.parse(readFileSync(t, "utf8")), declaredIds, t)) fails.push(p);
  expect("an undeclared credential id is reported", undeclaredCredentials({ nodes: [{ name: "n", credentials: { x: { id: "nope" } } }] }, declaredIds, "t").length === 1);

  // The key decisions, against a fake n8n that checks the owner's email, password and session.
  const f = fakeN8n();
  const keyFile = join(scratch, "check.keys.env");
  try {
    const now = Math.floor(Date.now() / 1000);
    const opts = (env: Record<string, string>, more: Partial<Options> = {}): Options => ({ base: f.base, env, envFile: keyFile, credentials: [], workflows: [], ...more });
    const file = () => parseEnv(readFileSync(keyFile, "utf8"));
    const base = { N8N_OWNER_PASSWORD: "Ob1-pw-1" };
    writeFileSync(keyFile, "", { mode: 0o600 });
    const r1 = await ensureApiKey(opts({ ...base }));
    const saved = file();
    const tag = saved.N8N_API_KEY_TAG;
    expect("no stored key: a mint, kept with its id, scopes and tag, expiring in 90 days", r1.minted && saved.N8N_API_KEY === r1.key && saved.N8N_API_KEY_ID !== undefined && saved.N8N_API_KEY_SCOPES === SCOPES.join(",") && /^[0-9a-f]{8}$/.test(tag ?? "") && Math.abs((r1.expiresAt ?? 0) - (now + 90 * 86400)) < 60);
    expect("the mint asked n8n for exactly SCOPES, under the file's tag", sameScopes(f.s.lastScopes, SCOPES) && [...f.s.keys.values()].every((k) => k.label.startsWith(`${KEY_LABEL}-${tag}-`)));
    const logins = f.s.logins;
    const r2 = await ensureApiKey(opts({ ...base, ...saved }));
    expect("a good stored key is reused without a sign-in", !r2.minted && r2.key === r1.key && f.s.logins === logins);
    const r3 = await ensureApiKey(opts({ ...base, ...saved, N8N_API_KEY: "h.e30.forged" }));
    expect("a refused key: a mint, and the file's other keys revoked", r3.minted && f.s.keys.size === 1 && r3.revoked === 1);
    const near = f.s.add(`${KEY_LABEL}-${tag}-near`, now + 3 * 86400);
    const r4 = await ensureApiKey(opts({ ...base, N8N_API_KEY: near.raw, N8N_API_KEY_ID: near.id, N8N_API_KEY_SCOPES: SCOPES.join(","), N8N_API_KEY_TAG: tag, N8N_API_KEY_TAG_OF: saved.N8N_API_KEY_TAG_OF }));
    expect("a key with 3 of 90 days left is renewed", r4.minted);
    const shortKey = f.s.add(`${KEY_LABEL}-${tag}-short`, now + 2.5 * 86400);
    const r5 = await ensureApiKey(opts({ ...base, N8N_API_KEY_DAYS: "3", N8N_API_KEY: shortKey.raw, N8N_API_KEY_ID: shortKey.id, N8N_API_KEY_SCOPES: SCOPES.join(","), N8N_API_KEY_TAG: tag, N8N_API_KEY_TAG_OF: saved.N8N_API_KEY_TAG_OF }));
    expect("a 3-day key with 2.5 days left is kept, not re-minted each run", !r5.minted);
    const KIT = ["execution:list", "execution:read"];
    const r6 = await ensureApiKey(opts({ ...base, ...file() }, { extraScopes: KIT }));
    expect("a caller asking for more scopes gets a key minted with them", r6.minted && sameScopes(f.s.lastScopes, [...SCOPES, ...KIT]) && sameScopes(file().N8N_API_KEY_SCOPES.split(","), [...SCOPES, ...KIT]));
    const r6b = await ensureApiKey(opts({ ...base, ...file() }));
    expect("a broader key is replaced for a caller asking for less, so the file does not keep the kit's reads", r6b.minted && sameScopes(f.s.lastScopes, SCOPES));
    f.s.probeStatus = 503;
    expect("a busy n8n (503) is an error, not a mint", await rejects(() => ensureApiKey(opts({ ...base, ...file() })), /answered 503.*not minting/));
    f.s.probeStatus = 403;
    expect("a 403 to the stored key counts as refused: a mint", (await ensureApiKey(opts({ ...base, ...file() }))).minted);
    f.s.probeStatus = 0;
    const r7 = await ensureApiKey(opts({ ...base, ...file() }, { rotate: true }));
    expect("--rotate mints and revokes the key it replaces", r7.minted && r7.revoked >= 1 && f.s.keys.size === 1);
    // A previous run minted and failed to delete; a hand-made key; another env file's key.
    f.s.add(`${KEY_LABEL}-${tag}-left-behind`, now + 80 * 86400);
    const handMade = f.s.add("made-by-hand", now + 80 * 86400);
    const otherFile = f.s.add(`${KEY_LABEL}-0ther0ne-2026-09-26T00:00:00.000Z`, now + 80 * 86400);
    const r8 = await provision(opts({ ...base, ...file() }));
    expect("a plain run sweeps this file's leftover, and keeps a hand-made key and another file's", !r8.key.minted && r8.key.revoked === 1 && f.s.keys.size === 3 && f.s.keys.has(handMade.id) && f.s.keys.has(otherFile.id));
    // A copy of the file carries its tag. The copy mints under a tag of its own and revokes nothing;
    // after the original rotates, both keys still answer (review pass 3: they revoked each other).
    const copyFile = join(scratch, "check.copy.env");
    try {
      writeFileSync(copyFile, readFileSync(keyFile, "utf8"), { mode: 0o600 });
      const cp = await ensureApiKey({ ...opts({ ...base, ...parseEnv(readFileSync(copyFile, "utf8")) }), envFile: copyFile });
      const cpEnv = parseEnv(readFileSync(copyFile, "utf8"));
      expect("a copied env file mints under a tag of its own and revokes nothing", cp.minted && cp.revoked === 0 && cpEnv.N8N_API_KEY_TAG !== tag);
      await ensureApiKey(opts({ ...base, ...file() }, { rotate: true }));
      const answers = async (k: string) => (await fetch(`${f.base}/api/v1/workflows?limit=1`, { headers: { "X-N8N-API-KEY": k } })).status;
      const again = await provision({ ...opts({ ...base, ...cpEnv }), envFile: copyFile });
      expect("after the original rotates, the copy's key and the original's both still answer", !again.key.minted && (await answers(cpEnv.N8N_API_KEY)) === 200 && (await answers(file().N8N_API_KEY)) === 200);
    } finally {
      rmSync(copyFile, { force: true });
    }
    // A moved file: without --adopt the old tag's keys are named and left; with it they are revoked.
    const movedFile = join(scratch, "check.moved.env");
    try {
      const orig = file();
      writeFileSync(movedFile, readFileSync(keyFile, "utf8"), { mode: 0o600 });
      const told = await provision({ ...opts({ ...base, ...parseEnv(readFileSync(movedFile, "utf8")) }), envFile: movedFile });
      expect("a moved file's first run names the old tag and its live keys, and revokes none", told.steps.some((s) => s.includes(`carried tag ${orig.N8N_API_KEY_TAG}`) && /1 key\(s\) under the old tag still live/.test(s)));
      writeFileSync(movedFile, readFileSync(keyFile, "utf8"), { mode: 0o600 });
      const adopted = await provision({ ...opts({ ...base, ...parseEnv(readFileSync(movedFile, "utf8")) }, { adopt: true }), envFile: movedFile });
      const origNow = await fetch(`${f.base}/api/v1/workflows?limit=1`, { headers: { "X-N8N-API-KEY": orig.N8N_API_KEY } });
      expect("--adopt revokes the old tag's keys", adopted.steps.some((s) => s.includes(`adopted tag ${orig.N8N_API_KEY_TAG}`)) && origNow.status === 401);
    } finally {
      rmSync(movedFile, { force: true });
    }
    // The mint writes the file before revoking anything. When THIS file's write
    // fails (its directory read-only, the same tag), the old key still answers.
    const roDir = mkdtempSync(join(tmpdir(), "ob1-provision-"));
    const roFile = join(roDir, "deploy.env");
    try {
      writeFileSync(roFile, "", { mode: 0o600 });
      await ensureApiKey({ ...opts({ ...base }), envFile: roFile });
      const held = parseEnv(readFileSync(roFile, "utf8"));
      chmodSync(roDir, 0o500);
      await ensureApiKey({ ...opts({ ...base, ...held }, { rotate: true }), envFile: roFile }).catch(() => {});
      const oldStill = await fetch(`${f.base}/api/v1/workflows?limit=1`, { headers: { "X-N8N-API-KEY": held.N8N_API_KEY } });
      expect("a mint whose env write fails revokes nothing: the old key still answers", oldStill.status === 200);
    } finally {
      chmodSync(roDir, 0o700);
      rmSync(roDir, { recursive: true, force: true });
    }
    const noId = file();
    delete noId.N8N_API_KEY_ID;
    expect("a stored key without its id is replaced, so the sweep knows what to keep", (await provision(opts({ ...base, ...noId }))).key.minted);
    expect("a stored id n8n no longer lists is replaced, not trusted", (await provision(opts({ ...base, ...file(), N8N_API_KEY_ID: "k-gone" }))).key.minted);
    // The same, with the mint failing: nothing may have been deleted first, so the file's key still works.
    const beforeFail = file();
    f.s.mintStatus = 500;
    await provision(opts({ ...base, ...beforeFail, N8N_API_KEY_ID: "k-gone" })).catch(() => {});
    f.s.mintStatus = 200;
    const stillWorks = await fetch(`${f.base}/api/v1/workflows?limit=1`, { headers: { "X-N8N-API-KEY": beforeFail.N8N_API_KEY } });
    expect("a run that cannot mint deletes nothing first: the file's key still answers", stillWorks.status === 200);
    const live = file();
    const decoy = f.s.add(`${KEY_LABEL}-${tag}-decoy`, now + 80 * 86400);
    const r9 = await provision(opts({ ...base, ...live, N8N_API_KEY_ID: decoy.id }));
    const healed = await fetch(`${f.base}/api/v1/workflows?limit=1`, { headers: { "X-N8N-API-KEY": file().N8N_API_KEY } });
    expect("a file whose key and id name two live keys ends with a working key", r9.key.minted && healed.status === 200);
    // SMD-2212: optional credentials, workflow references, per-pipeline instances, against the fake.
    const tdir = mkdtempSync(join(tmpdir(), "ob1-provision-"));
    try {
      const credFile = join(tdir, "..", `${basename(tdir)}.credentials.json`);
      writeFileSync(credFile, JSON.stringify([
        { id: "ob1inboundRun001", name: "run", type: "httpHeaderAuth", data: { name: "x-run", value: "${RUN_KEY}" } },
        { id: "ob1runnerKey0001", name: "runner", type: "httpHeaderAuth", data: { name: "x-runner-key", value: "${RUNNER_KEY}" } },
        { id: "ob1vendorOpt0001", name: "vendor", optional: true, type: "linearApi", data: { apiKey: "${VENDOR_KEY}" } },
      ]));
      const flow = (name: string, nodes: object[]) => JSON.stringify({ name, nodes: nodes.map((n: any) => ({ id: `${name.split(" ")[0].toLowerCase()}-${n.name}`, ...n })), connections: {}, settings: {} });
      writeFileSync(join(tdir, "sub.json"), flow("Sub", [{ name: "n", credentials: { linearApi: { id: "ob1vendorOpt0001" } } }]));
      writeFileSync(join(tdir, "top.json"), flow("Top", [{ name: "tool", parameters: { workflowId: { value: "ob1wf:sub" } } }]));
      writeFileSync(join(tdir, "plain.json"), flow("Plain", [{ name: "call", parameters: { workflowId: { value: "ob1wf:leaf" } } }]));
      writeFileSync(join(tdir, "leaf.json"), flow("Leaf", [{ name: "x" }]));
      writeFileSync(join(tdir, `imp${PER_PIPELINE}`), flow("Import {{pipeline}}", [{ name: "hook", webhookId: "{{pipeline.webhookId}}", parameters: { path: "imp-{{pipeline}}", every: "{{pipeline.everyHours}}", wait: "{{pipeline.timeoutMs}}", expr: "={{ $json.x }}" }, credentials: { httpHeaderAuth: { id: "ob1runnerKey0001" } } }]));
      const pipes: Pipeline[] = [{ name: "alpha", system: "alpha", scope: "alpha:x", emitter: ["bun", "a.ts"], everyHours: 6, network: [] }, { name: "beta", system: "beta", scope: "beta:x", emitter: ["bun", "b.ts"], everyHours: 24, network: [] }];
      const run = (env: Record<string, string>) => provision(opts({ ...base, ...file(), ...env }, { credentials: [credFile], workflows: templatesIn(tdir), pipelines: pipes }));
      const keys16 = { RUN_KEY: "r".repeat(32), RUNNER_KEY: "n".repeat(32) };
      f.s.workflows.clear(); f.s.credentials.length = 0;
      const without = await run(keys16);
      const names = [...f.s.workflows.values()].map((w) => w.name).sort();
      expect(`an unset optional credential is skipped with every workflow that needs it, a workflow naming a skipped one included (${names.join(",")})`, names.join() === "Import alpha,Import beta,Leaf,Plain" && !f.s.credentials.includes("vendor") && without.steps.some((l) => /skipped workflow sub: it needs credential "vendor" \(VENDOR_KEY is not set\)/.test(l)) && without.steps.some((l) => /skipped workflow top: it names ob1wf:sub, which was skipped/.test(l)));
      const byName = (n: string) => [...f.s.workflows].find(([, w]) => w.name === n);
      const leafId = byName("Leaf")?.[0];
      expect("a workflow reference becomes the id of the workflow it names, loaded first", leafId !== undefined && byName("Plain")?.[1].nodes[0].parameters.workflowId.value === leafId);
      const [alpha, beta] = [byName("Import alpha")?.[1].nodes[0], byName("Import beta")?.[1].nodes[0]];
      expect("a per-pipeline template is loaded once per pipeline: its name, path and schedule filled, n8n's own expression left alone", alpha?.parameters.path === "imp-alpha" && alpha.parameters.every === 6 && beta?.parameters.every === 24 && alpha.parameters.expr === "={{ $json.x }}" && alpha.parameters.wait === 3_660_000);
      expect("each instance's webhook id is its own, and the same on every run", /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/.test(alpha?.webhookId ?? "") && alpha?.webhookId !== beta?.webhookId && instanceFor({ w: "{{pipeline.webhookId}}" }, pipes[0], "imp").w === alpha?.webhookId);
      f.s.workflows.clear();
      await run({ ...keys16, VENDOR_KEY: "v".repeat(32) });
      expect("with the optional credential set, its workflows load too", ["Sub", "Top"].every((n) => byName(n)) && byName("Top")?.[1].nodes[0].parameters.workflowId.value === byName("Sub")?.[0]);
      // Review pass 1: unsetting the key, or dropping a pipeline, left the old workflows published.
      f.s.unpublished.length = 0; f.s.deletedCreds.length = 0;
      const unset = await run(keys16);
      expect(`unsetting the optional key again unpublishes its workflows and deletes its credential (${f.s.unpublished.join(",")}; ${f.s.deletedCreds.join(",")})`, f.s.unpublished.sort().join() === "Sub,Top" && f.s.deletedCreds.join() === "vendor" && unset.steps.some((l) => /unpublished "Top": its template was skipped this run/.test(l)) && unset.steps.some((l) => /deleted credential "vendor"/.test(l)) && unset.steps.some((l) => /^skipped credential "vendor" \(VENDOR_KEY is not set\)$/.test(l)));
      f.s.unpublished.length = 0;
      const dropped = await provision(opts({ ...base, ...file(), ...keys16 }, { credentials: [credFile], workflows: templatesIn(tdir), pipelines: [pipes[0]] }));
      expect(`a pipeline taken out of the allowlist has its instance unpublished, and nothing else, saying why (${f.s.unpublished.join(",")})`, f.s.unpublished.join() === "Import beta" && dropped.steps.some((l) => /unpublished "Import beta": its pipeline is not in pipelines\.json/.test(l)));
      const none = await provision(opts({ ...base, ...file(), ...keys16 }, { credentials: [credFile], workflows: templatesIn(tdir), pipelines: [] }));
      expect("an empty allowlist is said, not left as \"0 created\"", none.steps.some((l) => /^import template: no pipelines in pipelines\.json yet/.test(l)));
      // An operator's own workflow whose name fits the pattern, without the template's node ids, is left alone (review pass 2).
      f.s.workflows.set("hand", { name: "Import gamma", nodes: [{ id: "operator-node", name: "x" }] });
      f.s.active.add("hand");
      f.s.unpublished.length = 0;
      await run(keys16);
      expect(`a hand-made workflow named like an instance is not unpublished (${f.s.unpublished.join(",")})`, f.s.active.has("hand") && !f.s.unpublished.includes("Import gamma"));
      f.s.workflows.delete("hand"); f.s.active.delete("hand");
      expect("the listing is read to its last page (the fake answers three per page)", f.s.workflows.size > 3);
      expect("a Basic credential's user name is not a secret: two may share one", sharedSecrets([{ name: "a", type: "httpBasicAuth", data: { user: "operator-account-1", password: "p".repeat(32) } }, { name: "b", type: "httpBasicAuth", data: { user: "operator-account-1", password: "q".repeat(32) } }]).length === 0);
      expect("a key --init writes, unset, is named with --init as the remedy", throws(() => render('"${OB1_RUNNER_KEY}"', {}, "t"), /OB1_RUNNER_KEY, which the env file does not set — run `bun deploy\/orchestration\/provision.ts --init` \(with the same --env-file\)/));
      expect("a schedule placeholder becomes n8n's hours or days", JSON.stringify(instanceFor({ i: "{{pipeline.schedule}}" }, pipes[0], "imp").i) === JSON.stringify({ field: "hours", hoursInterval: 6 }) && JSON.stringify(instanceFor({ i: "{{pipeline.schedule}}" }, pipes[1], "imp").i) === JSON.stringify({ field: "days", daysInterval: 1 }));
      expect("a typed placeholder in a key is refused, and an embedded one is told where it may stand", throws(() => instanceFor({ "{{pipeline.schedule}}": 1 }, pipes[0], "imp"), /cannot be a key/) && throws(() => instanceFor({ x: "every {{pipeline.schedule}}" }, pipes[0], "imp"), /as a whole value/));
      expect("a placeholder in a key is filled too (connections are keyed by node name)", JSON.stringify(instanceFor({ "Run {{pipeline}}": 1 }, pipes[0], "imp")) === JSON.stringify({ "Run alpha": 1 }) && throws(() => instanceFor({ "{{pipeline.nmae}}": 1 }, pipes[0], "imp"), /not a pipeline placeholder/));
      f.s.unpublished.length = 0;
      await run(keys16);
      expect("a run that changes nothing unpublishes nothing", f.s.unpublished.length === 0);
      expect("one of OB1's keys reused as a vendor's key is refused", sharedSecrets([{ name: "runner", type: "httpHeaderAuth", data: { name: "x-runner-key", value: "n".repeat(32) } }, { name: "vendor", type: "linearApi", data: { apiKey: "n".repeat(32) } }]).length === 1);
      expect("one of OB1's keys inside a longer value (`Bearer <key>`) is refused", sharedSecrets([{ name: "runner", type: "httpHeaderAuth", data: { name: "x-runner-key", value: "n".repeat(32) } }, { name: "b", type: "httpHeaderAuth", data: { name: "Authorization", value: `Bearer ${"n".repeat(32)}` } }]).length === 1);
      expect("an instance's HTTP wait is the runner's deadline and a minute", instanceFor({ t: "{{pipeline.timeoutMs}}" }, pipes[0], "imp").t === 3_660_000 && instanceFor({ t: "{{pipeline.timeoutMs}}" }, pipes[0], "imp", 7200).t === 7_260_000);
      expect("`{{pipelines}}` is a typo, not text", throws(() => instanceFor({ x: "{{pipelines}}" }, pipes[0], "imp"), /not a pipeline placeholder/));
      writeFileSync(join(tdir, `door${PER_PIPELINE}`), flow("Door {{pipeline}}", [{ name: "call", parameters: { workflowId: { value: "ob1wf:imp:{{pipeline}}" } } }]));
      f.s.workflows.clear();
      await run(keys16);
      expect("a per-pipeline template names its own pipeline's instance of another, which loads first", byName("Door alpha")?.[1].nodes[0].parameters.workflowId.value === byName("Import alpha")?.[0] && byName("Door beta")?.[1].nodes[0].parameters.workflowId.value === byName("Import beta")?.[0]);
      rmSync(join(tdir, `door${PER_PIPELINE}`));
      f.s.workflows.clear();
      await run({ ...keys16, OB1_RUNNER_TIMEOUT_S: "120" });
      expect("an instance waits the env file's OB1_RUNNER_TIMEOUT_S and a minute", byName("Import alpha")?.[1].nodes[0].parameters.wait === 180_000);
      expect("a timeout that is not a positive number is refused", await rejects(() => run({ ...keys16, OB1_RUNNER_TIMEOUT_S: "soon" }), /OB1_RUNNER_TIMEOUT_S must be a positive number/));
      expect("the runner's key reused as an inbound key is refused before anything is written", await rejects(() => run({ RUN_KEY: "n".repeat(32), RUNNER_KEY: "n".repeat(32) }), /credentials "run" and "runner" hold the same secret/));
      expect("a vendor's key may serve two credentials of its own type", sharedSecrets([{ name: "a", type: "linearApi", data: { apiKey: "k".repeat(40) } }, { name: "b", type: "linearApi", data: { apiKey: "k".repeat(40) } }]).length === 0);
      expect("a required credential whose value is unset still refuses the run", await rejects(() => run({ RUN_KEY: "r".repeat(32) }), /names RUNNER_KEY, which the env file does not set/));
      writeFileSync(join(tdir, "orphan.json"), flow("Orphan", [{ name: "call", parameters: { workflowId: { value: "ob1wf:nowhere" } } }]));
      expect("a reference to no template is refused", await rejects(() => run(keys16), /names workflow ob1wf:nowhere, which no template is/));
      rmSync(join(tdir, "orphan.json"));
      writeFileSync(join(tdir, "leaf.json"), flow("Leaf", [{ name: "x", parameters: { workflowId: { value: "ob1wf:plain" } } }]));
      expect("two templates naming each other are refused", await rejects(() => run(keys16), /name each other in a cycle/));
    } finally {
      rmSync(tdir, { recursive: true, force: true });
      rmSync(join(tdir, "..", `${basename(tdir)}.credentials.json`), { force: true });
    }

    // SMD-5502: a plugin's workflows, against the fake. The checkout is a scratch directory of plugins.
    const pdir = mkdtempSync(join(tmpdir(), "ob1-provision-plugins-"));
    const inStepDir = mkdtempSync(join(tmpdir(), "ob1-provision-renamed-"));
    const templateCreds = join(scratch, "check.plugin-creds.json");
    try {
      // A plugin's workflows.json: a declaration for each of `flows`, each of them `d`.
      const declares = (name: string, flows: string[], d: unknown = {}) => writeFileSync(join(pdir, name, DECLARATIONS_FILE), JSON.stringify(Object.fromEntries(flows.map((w) => [w, d]))));
      // A plugin as its author leaves it: each of its files declared, and one whose trigger's path a case has moved
      // named for the path it is on now (rule 11), handed over from a directory beside the checkout's.
      const inStep = (p: PluginFiles): PluginFiles => {
        const files = p.files.map((from) => {
          let path: string | undefined;
          try { path = triggerPath(JSON.parse(readFileSync(from, "utf8"))); } catch { return from; }
          const name = path?.startsWith(`${p.plugin}/`) ? `${path.slice(p.plugin.length + 1)}.json` : "";
          const to = join(inStepDir, p.plugin, "workflows", name);
          if (!WORKFLOW_FILE.test(name) || !WORKFLOW_FILE.test(basename(from)) || name === basename(from) || p.files.some((f) => basename(f) === name && triggerPath(JSON.parse(readFileSync(f, "utf8"))) === path)) return from;
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(from, to);
          return to;
        });
        return { ...p, files, declared: declaredWorkflows(JSON.stringify(Object.fromEntries(files.filter((f) => WORKFLOW_FILE.test(basename(f))).map((f) => [basename(f, ".json"), {}])))) };
      };
      const plugin = (name: string, files: Record<string, string> = {}) => {
        mkdirSync(join(pdir, name, "workflows"), { recursive: true });
        writeFileSync(join(pdir, name, "index.ts"), "");
        declares(name, ["one-thought"]);
        for (const [name2, text] of Object.entries(files)) writeFileSync(join(pdir, name, "workflows", name2), text);
      };
      const exampleFile = join(pdir, "example", "workflows", "one-thought.json");
      plugin("example", { "one-thought.json": PASSING_TEXT });
      plugin("other", { "one-thought.json": JSON.stringify(keepsEveryRule("other", null)) });
      mkdirSync(join(pdir, "not-a-plugin"));
      mkdirSync(join(pdir, "bare"));
      writeFileSync(join(pdir, "bare", "index.ts"), "");
      writeFileSync(join(pdir, "example", "workflows", "notes.txt"), "not a workflow");
      const keyX = "x".repeat(64), keyY = "y".repeat(64), trigger = "t".repeat(64);
      const penv: Record<string, string> = { ...base, MCP_ACCESS_KEYS: `run-example:run:${hashKey(keyX)},run-other:run:${hashKey(keyY)},n8n:capture:${hashKey(cap)},laptop:write:${hashKey(wr)}`, OB1_TRIGGER_KEY: trigger, OB1_RUN_KEYS: `example=${keyX} other=${keyY}`, VENDOR_KEY: "v".repeat(40) };
      const prun = (env: Record<string, string>, enabled: string, more: Partial<Options> = {}, change: (p: PluginFiles[]) => PluginFiles[] = (p) => p) =>
        provision(opts({ ...env, ...file() }, { plugins: change(pluginsIn(pdir, enabled).map(inStep)), ...more }));
      const held = (name: string) => [...f.s.workflows].find(([, w]) => w.name === name);
      const credId = (name: string) => [...f.s.creds].find(([, n]) => n === name)?.[0];
      const published = (name: string) => { const id = held(name)?.[0]; return id !== undefined && f.s.active.has(id); };
      const reset = () => { f.s.workflows.clear(); f.s.active.clear(); f.s.paths.clear(); f.s.creds.clear(); f.s.credBodies.clear(); f.s.unpublished.length = 0; f.s.deletedCreds.length = 0; f.s.events.length = 0; };
      reset();

      expect("pluginsIn lists the directories that hold an index.ts, OB1_PLUGINS' as enabled, each with the entries of its workflows directory that have .json in their name", pluginsIn(pdir, "example").map((p) => `${p.plugin}:${p.enabled}:${p.files.map((x) => basename(x)).join("+")}`).join() === "bare:false:,example:true:one-thought.json,other:false:one-thought.json");
      expect("pluginsIn reads OB1_PLUGINS as the servers do: trimmed, blanks dropped", pluginsIn(pdir, " example , ,other,").filter((p) => p.enabled).map((p) => p.plugin).join() === "example,other" && pluginsIn(pdir, undefined).every((p) => !p.enabled));
      expect("a name OB1_PLUGINS gives that is no plugin here is refused", throws(() => pluginsIn(pdir, "example,exmaple"), /^OB1_PLUGINS names its entry 2, which is no plugin in this checkout \([^)]*\): its entries are plugins' names, separated by commas, and the plugins here are [a-z, -]*\bexample\b[a-z, -]*$/) && throws(() => pluginsIn(pdir, "not-a-plugin,nowhere"), /its entry 1, its entry 2, which are no plugins/));
      expect("the command line's plugins are the checkout's, with those the env file's OB1_PLUGINS names enabled", cliPlugins({ OB1_PLUGINS: "example" }).filter((p) => p.enabled).map((p) => p.plugin).join() === "example" && cliPlugins({}).length > 1 && !cliPlugins({}).some((p) => p.enabled) && cliPlugins({}).some((p) => p.plugin === "example"));
      mkdirSync(join(pdir, "linked"));
      writeFileSync(join(pdir, "linked", "index.ts"), "");
      symlinkSync(join(pdir, "example", "workflows"), join(pdir, "linked", "workflows"));
      expect("an enabled plugin's workflows directory that is a link is refused, and one not enabled is read as none", throws(() => pluginsIn(pdir, "linked"), /plugins\/linked\/workflows is not a directory of its own/) && pluginsIn(pdir, "example").find((p) => p.plugin === "linked")?.files.length === 0);
      mkdirSync(join(pdir, "filed"));
      writeFileSync(join(pdir, "filed", "index.ts"), "");
      writeFileSync(join(pdir, "filed", "workflows"), "not a directory");
      expect("an enabled plugin's workflows that is a plain file is refused too", throws(() => pluginsIn(pdir, "filed"), /plugins\/filed\/workflows is not a directory of its own/) && pluginsIn(pdir, "example").find((p) => p.plugin === "filed")?.files.length === 0);
      rmSync(join(pdir, "filed"), { recursive: true, force: true });
      rmSync(join(pdir, "linked"), { recursive: true, force: true });
      symlinkSync(join(pdir, "example"), join(pdir, "alias"));
      mkdirSync(join(pdir, "half"));
      symlinkSync(join(pdir, "example", "index.ts"), join(pdir, "half", "index.ts"));
      expect("a linked plugin directory, and a directory whose index.ts is a link, are no plugins", !pluginsIn(pdir, "example").some((p) => p.plugin === "alias" || p.plugin === "half") && throws(() => pluginsIn(pdir, "alias"), /names its entry 1, which is no plugin/) && throws(() => pluginsIn(pdir, "half"), /names its entry 1, which is no plugin/));
      rmSync(join(pdir, "alias"));
      rmSync(join(pdir, "half"), { recursive: true, force: true });
      expect("a name OB1_PLUGINS gives twice is refused, as the servers refuse it", throws(() => pluginsIn(pdir, "example,other, example"), /^OB1_PLUGINS names "example" twice$/));
      const refusal = (raw: string) => { try { pluginsIn(pdir, raw); return ""; } catch (e) { return (e as Error).message; } };
      const enabledBy = (raw: string) => pluginsIn(pdir, raw).filter((p) => p.enabled).map((p) => p.plugin).join();
      expect("OB1_PLUGINS is read as compose hands it to the servers: a comment after the value dropped, and the quotes around a value that has one", enabledBy("example # the plugins I use") === "example" && enabledBy(`"example" # the ones I use`) === "example" && enabledBy(`'example,other' # two`) === "example,other" && enabledBy(`"example"`) === "example" && enabledBy("# none yet") === "" && /names its entry 1, which is no plugin/.test(refusal(`"example # unclosed`)) && /names its entry 1, which is no plugin/.test(refusal("example other")));
      expect("an entry of OB1_PLUGINS that is no plugin is said by its place, never its text, whatever its shape", [["example,exmaple#x", "exmaple"], ["exmaple,Example", "xample"], [`example,example=${keyX},${keyX}`, "xxxx"], [`Ob1-${"0f".repeat(12)}`, "Ob1-"], [`${"k".repeat(31)},short`, "kkk|short"]].every(([raw, part]) => /^OB1_PLUGINS names its entry \d(, its entry \d)*, which (is no plugin|are no plugins) in this checkout/.test(refusal(raw)) && !new RegExp(part).test(refusal(raw).replace(/the plugins here are .*$/, "").replace(/\([^)]*\)/, ""))));
      writeFileSync(join(pdir, "other", "workflows", "Loud.JSON"), "{}");
      writeFileSync(join(pdir, "other", "workflows", "old.json.bak"), "{}");
      expect("an entry with .json in its name, in any spelling, is one of a plugin's files, refused where it would load", pluginsIn(pdir, "").find((p) => p.plugin === "other")?.files.map((x) => basename(x)).join() === "Loud.JSON,old.json.bak,one-thought.json" && throws(() => planPluginWorkflows(pluginsIn(pdir, "other"), penv), /plugins\/other\/workflows\/Loud\.JSON: is not named as a workflow file is.*plugins\/other\/workflows\/old\.json\.bak: is not named as a workflow file is/));
      rmSync(join(pdir, "other", "workflows", "Loud.JSON"));
      rmSync(join(pdir, "other", "workflows", "old.json.bak"));
      writeFileSync(join(pdir, "elsewhere.json"), JSON.stringify({ name: "other: linked", nodes: [] }));
      symlinkSync(join(pdir, "elsewhere.json"), join(pdir, "other", "workflows", "linked.json"));
      writeFileSync(join(pdir, "other", "workflows", "old.json.bak"), JSON.stringify({ name: "other: an old one", nodes: [] }));
      expect("a file of a plugin that is not loaded is read for its workflow's name only where it is a regular file, named as a workflow file is", planPluginWorkflows(pluginsIn(pdir, "example"), penv).known.map((kn) => kn.name).join() === "other: one thought");
      rmSync(join(pdir, "other", "workflows", "linked.json"));
      rmSync(join(pdir, "other", "workflows", "old.json.bak"));
      rmSync(join(pdir, "elsewhere.json"));
      const notAPair = "is not plugin=key (pairs are separated by spaces, and a comment after the value is read as part of it)";
      expect("OB1_RUN_KEYS is read as plugin=key pairs, and a pair that is none, or a name given twice, is said by its place, never its text", runKeysOf(`a=${keyX}  b=k=1`).keys.get("b") === "k=1" && runKeysOf(undefined).keys.size === 0 && runKeysOf(`a=1 =${keyX}`).problem === `OB1_RUN_KEYS's entry 2 ${notAPair}` && runKeysOf(`a= b=1`).problem === `OB1_RUN_KEYS's entry 1 ${notAPair}` && runKeysOf(keyX).problem === `OB1_RUN_KEYS's entry 1 ${notAPair}` && runKeysOf(`${keyX}=example b=1 ${keyX}=other`).problem === "OB1_RUN_KEYS's entries 1 and 3 name one plugin" && runKeysOf(`a=${keyX} # the keys`).problem === `OB1_RUN_KEYS's entry 2 ${notAPair}`);

      // A workflow that keeps every rule loads: its credentials made, the run key's pinned, and put in place by n8n's own ids.
      const first = await prun(penv, "example");
      const stored = held("example: one thought")?.[1];
      const file1 = JSON.parse(PASSING_TEXT);
      const credOf = (w: any, node: string) => w?.nodes.find((x: any) => x.name === node)?.credentials?.httpHeaderAuth;
      expect("an enabled plugin's workflow is loaded and published, and one not enabled is not", published("example: one thought") && held("other: one thought") === undefined && first.steps.includes("plugin workflows: 1 created, 0 replaced, 1 published, of example"));
      expect("the trigger's credential is the trigger key's, by n8n's id and name", credId(TRIGGER_CREDENTIAL_NAME) !== undefined && JSON.stringify(credOf(stored, "Run")) === JSON.stringify({ id: credId(TRIGGER_CREDENTIAL_NAME), name: TRIGGER_CREDENTIAL_NAME }));
      expect("each brain call's credential is the plugin's own run key's, by n8n's id and name", ["Fetch the input", "List one thought"].every((x) => JSON.stringify(credOf(stored, x)) === JSON.stringify({ id: credId(runCredentialName("example")), name: runCredentialName("example") })));
      expect("no id a file names a credential by reaches n8n", !/ob1trigger|ob1run:/.test(JSON.stringify(stored)));
      expect("what is loaded is the file's name, nodes, connections and settings, the credentials aside", JSON.stringify(Object.keys(stored).sort()) === JSON.stringify(["connections", "name", "nodes", "settings"]) && JSON.stringify(stored.settings) === JSON.stringify(file1.settings) && JSON.stringify(stored.connections) === JSON.stringify(file1.connections) && JSON.stringify(stored.nodes.map(({ credentials: _c, ...rest }: any) => rest)) === JSON.stringify(file1.nodes.map(({ credentials: _c, ...rest }: any) => rest)));
      expect("the trigger key's credential carries the key in its header and no pin", JSON.stringify(f.s.credBodies.get(TRIGGER_CREDENTIAL_NAME)) === JSON.stringify({ name: TRIGGER_CREDENTIAL_NAME, type: "httpHeaderAuth", data: { name: "x-ob1-trigger", value: trigger } }));
      expect("a plugin's run credential carries its key in the header the REST core reads, pinned to the REST core's run listener", JSON.stringify(f.s.credBodies.get(runCredentialName("example"))) === JSON.stringify({ name: "OB1 run — example", type: "httpHeaderAuth", data: { name: "x-brain-key", value: keyX, allowedHttpRequestDomains: "domains", allowedDomains: "run.ob1.internal" } }));
      expect("a plugin that is not enabled gets no credential", !f.s.credBodies.has(runCredentialName("other")));
      const again = await prun({ ...penv, OB1_RUN_KEYS: `example=${keyY} other=${keyX}` }, "example");
      expect("a second run replaces the workflow and patches its credentials, a changed key with them", again.steps.includes("plugin workflows: 0 created, 1 replaced, 1 published, of example") && f.s.workflows.size === 1 && f.s.credBodies.get(runCredentialName("example")).data.value === keyY && [...f.s.creds.values()].filter((name) => name === runCredentialName("example")).length === 1);
      await prun(penv, "example");

      // Refusals: each before anything is written, and a rule's in the rules' own words.
      const before = () => JSON.stringify([[...f.s.workflows], [...f.s.creds], [...f.s.credBodies], f.s.events, f.s.logins]);
      const untouched = before();
      const heard: string[] = [];
      const vendor =(data: Record<string, unknown>, more: Record<string, unknown> = {}) => [{ id: "exampleVendorKey", name: "Example vendor", type: "httpHeaderAuth", data: { name: "x-api-key", value: "${VENDOR_KEY}", ...data }, ...more }];
      const pinnedTo = (host: string) => ({ allowedHttpRequestDomains: "domains", allowedDomains: host });
      const withCredentials = (credentials: any[]) => (p: PluginFiles[]) => p.map((x) => (x.plugin === "example" ? { ...x, credentials } : x));
      const refuses = async (what: string, workflow: any, re: RegExp, credentials?: any[], env = penv) => {
        writeFileSync(exampleFile, typeof workflow === "string" ? workflow : JSON.stringify(workflow));
        let said = "";
        try { await prun(env, "example", {}, credentials ? withCredentials(credentials) : undefined); } catch (e) { said = (e as Error).message; }
        writeFileSync(exampleFile, PASSING_TEXT);
        heard.push(said);
        expect(`${what} (${said.slice(0, 200) || "not refused"})`, said.startsWith("plugin workflows refused: ") && re.test(said) && before() === untouched);
      };
      const planted = (change: (w: any) => void, vendorToo = false) => { const w = keepsEveryRule("example", vendorToo ? undefined : null); change(w); return w; };
      await refuses("a Code node is refused", planted((w) => { w.nodes.push({ id: "5b0e5502-0007-4e4c-8f20-000000000007", name: "Code", type: "n8n-nodes-base.code", typeVersion: 2, position: [1100, 0], parameters: {} }); }), /plugins\/example\/workflows\/one-thought\.json: node "Code": .*\(rule 9: plugins\/README\.md/);
      await refuses("a workflow that saves runs is refused", planted((w) => { w.settings.saveDataSuccessExecution = "all"; }), /one-thought\.json: settings: saveDataSuccessExecution is "all", not "none".*\(rule 1:/);
      await refuses("an unpinned credential is refused, by the pin n8n is given", planted(() => {}, true), /one-thought\.json: credential exampleVendorKey: is pinned to no host.*\(rule 8:/, vendor({}));
      await refuses("a credential n8n may send anywhere is unpinned whatever host it names", planted(() => {}, true), /credential exampleVendorKey: is pinned to no host/, vendor({ allowedHttpRequestDomains: "all", allowedDomains: "api.vendor.example" }));
      await refuses("a credential pinned to ollama is refused", planted(() => {}, true), /one-thought\.json: credential exampleVendorKey: is pinned to "ollama", which is not one outside host's name.*\(rule 8:/, vendor(pinnedTo("ollama")));
      await refuses("an outside credential pinned to the REST core's main listener is refused", planted(() => {}, true), /credential exampleVendorKey: is pinned to "api"/, vendor(pinnedTo("api")));
      await refuses("an outside credential pinned to the REST core's run listener is refused: that host takes the run key alone", planted(() => {}, true), /credential exampleVendorKey: is pinned to "run\.ob1\.internal", a name of this machine or its networks/, vendor(pinnedTo("run.ob1.internal")));
      await refuses("a pin not written as the rules read it is refused", planted(() => {}, true), /credential exampleVendorKey is pinned to "API\.vendor\.example", which is not written as the rules read it/, vendor(pinnedTo("API.vendor.example")));
      await refuses("an outside credential no declaration gives is refused", planted(() => {}, true), /\(rule 8:/);
      await refuses("an outside credential whose value is unset is refused", planted(() => {}, true), /plugin example's credential exampleVendorKey names VENDOR_KEY, which the env file does not set/, vendor(pinnedTo("api.vendor.example")), { ...penv, VENDOR_KEY: "" });
      await refuses("an outside credential that holds a brain key is refused, as an outside credential", planted(() => {}, true), /plugin example: credential exampleVendorKey holds a brain key \(n8n, capture scope\) — an outside credential carries none/, vendor(pinnedTo("api.vendor.example")), { ...penv, VENDOR_KEY: cap });
      await refuses("an outside credential with no id is refused", planted(() => {}, true), /plugin example: an outside credential has no id/, [{ name: "No id", type: "httpHeaderAuth", data: {} }]);
      await refuses("an outside credential that declares a brain scope is refused", planted(() => {}, true), /credential exampleVendorKey declares brainScope capture — a plugin's one brain credential is its run key's/, vendor(pinnedTo("api.vendor.example"), { brainScope: "capture" }));
      await refuses("another plugin's run key is refused", planted((w) => { w.nodes[2].credentials.httpHeaderAuth.id = "ob1run:other"; }), /one-thought\.json: node "List one thought": .*\(rule (8|10):/);
      await refuses("a file that is not JSON is refused", "{ not json", /one-thought\.json: workflow: is not JSON/);
      await refuses("with no trigger key, an enabled plugin's workflows are refused", file1, /the workflows of example need OB1_TRIGGER_KEY, which the env file does not set/, undefined, { ...penv, OB1_TRIGGER_KEY: "" });
      await refuses("a short trigger key is refused", file1, /OB1_TRIGGER_KEY is 12 characters, under 32/, undefined, { ...penv, OB1_TRIGGER_KEY: "t".repeat(12) });
      await refuses("a trigger key of 31 characters is refused", file1, /OB1_TRIGGER_KEY is 31 characters, under 32/, undefined, { ...penv, OB1_TRIGGER_KEY: "t".repeat(31) });
      expect("and one of 32 is taken", !throws(() => planPluginWorkflows(pluginsIn(pdir, "example"), { ...penv, OB1_TRIGGER_KEY: "t".repeat(32) }), /./));
      await refuses("a trigger key with a tab in it is refused", file1, /OB1_TRIGGER_KEY holds white space, or a character a header does not carry/, undefined, { ...penv, OB1_TRIGGER_KEY: `${"t".repeat(30)}\t${"t".repeat(30)}` });
      await refuses("the legacy single key as the trigger key is refused", file1, /OB1_TRIGGER_KEY is a brain key \(MCP_ACCESS_KEY \(legacy\), write scope\)/, undefined, { ...penv, MCP_ACCESS_KEY: legacy, OB1_TRIGGER_KEY: legacy });
      await refuses("with no run key for it, a plugin's workflows are refused, with the way to mint one", file1, /plugin example's workflows need its run key, which OB1_RUN_KEYS does not give: mint one \(cd server-portable && bun keygen\.ts --name run-example --scope run\)/, undefined, { ...penv, OB1_RUN_KEYS: `other=${keyY}` });
      await refuses("and with OB1_RUN_KEYS empty", file1, /plugin example's workflows need its run key, which OB1_RUN_KEYS does not give/, undefined, { ...penv, OB1_RUN_KEYS: "" });
      await refuses("or unset", file1, /plugin example's workflows need its run key, which OB1_RUN_KEYS does not give/, undefined, Object.fromEntries(Object.entries(penv).filter(([name]) => name !== "OB1_RUN_KEYS")));
      await refuses("OB1_RUN_KEYS that cannot be read is refused once, not as a missing key too", file1, /^plugin workflows refused: OB1_RUN_KEYS's entry 1 is not plugin=key \(pairs are separated by spaces, and a comment after the value is read as part of it\)$/, undefined, { ...penv, OB1_RUN_KEYS: `=${keyX}` });
      await refuses("a pair that names no plugin of the checkout is refused by its place, a pair written backwards among them", file1, /^plugin workflows refused: OB1_RUN_KEYS's entry 2 names no plugin of this checkout; OB1_RUN_KEYS's entry 3 names no plugin of this checkout$/, undefined, { ...penv, OB1_RUN_KEYS: `example=${keyX} exmaple=${keyY} ${keyY}=other` });
      for (const [how, value] of [["a comma and a second pair", `${keyX},other=${keyY}`], ["quotes", `"${keyX}"`], ["another plugin's key and a comma", `${keyY},${keyX}`], ["a word", `Bearer:${keyX}`]]) {
        await refuses(`a run key with ${how} beside it is refused: the value is sent whole, so it must be the key`, file1, /credential "OB1 run — example": its value is not a run key as it stands, though part of it is a brain key \(run-(example|other)\) — OB1_RUN_KEYS's pairs are separated by spaces/, undefined, { ...penv, OB1_RUN_KEYS: `example=${value}` });
      }
      await refuses("a trigger key with a comment after it is refused: compose would read another value", file1, /^plugin workflows refused: OB1_TRIGGER_KEY holds white space, or a character a header does not carry/, undefined, { ...penv, OB1_TRIGGER_KEY: `${trigger} # the trigger key` });
      await refuses("a trigger key with a character no header carries is refused", file1, /^plugin workflows refused: OB1_TRIGGER_KEY holds white space, or a character a header does not carry/, undefined, { ...penv, OB1_TRIGGER_KEY: `${trigger}${String.fromCharCode(233)}` });
      await refuses("and so is one with the control character after printable ASCII's last", file1, /^plugin workflows refused: OB1_TRIGGER_KEY holds white space, or a character a header does not carry/, undefined, { ...penv, OB1_TRIGGER_KEY: `${trigger}${String.fromCharCode(127)}` });
      await refuses("a trigger key that only holds a brain key is refused too", file1, /^plugin workflows refused: OB1_TRIGGER_KEY is a brain key \(run-other, run scope\)/, undefined, { ...penv, OB1_TRIGGER_KEY: `x:${keyY}` });
      await refuses("an outside credential that names no type is refused", planted(() => {}, true), /plugin example: credential exampleVendorKey names no credential type/, vendor(pinnedTo("api.vendor.example"), { type: "" }));
      await refuses("a run key the brain does not list is refused, with the way to list it", file1, /credential "OB1 run — example": its key's hash is not in MCP_ACCESS_KEYS — add the line keygen printed for this key, or mint one \(cd server-portable && bun keygen\.ts --name <a name> --scope run\) and put it in OB1_RUN_KEYS, then recreate the REST core/, undefined, { ...penv, OB1_RUN_KEYS: `example=${"z".repeat(64)}` });
      await refuses("a capture key as a plugin's run key is refused, as a run credential", file1, /credential "OB1 run — example" is a plugin's run credential and holds n8n, a capture-scope key — OB1_RUN_KEYS takes run-scope keys/, undefined, { ...penv, OB1_RUN_KEYS: `example=${cap}` });
      await refuses("a write key as a plugin's run key is refused", file1, /credential "OB1 run — example": it holds laptop, a WRITE-scope brain key — a plugin's run credential holds its plugin's run key, never a write key/, undefined, { ...penv, OB1_RUN_KEYS: `example=${wr}` });
      await refuses("a brain key as the trigger key is refused, in words for the trigger key", file1, /^plugin workflows refused: OB1_TRIGGER_KEY is a brain key \(run-other, run scope\): the trigger key is a random value of its own/, undefined, { ...penv, OB1_TRIGGER_KEY: keyY });
      await refuses("so is a capture key as the trigger key", file1, /OB1_TRIGGER_KEY is a brain key \(n8n, capture scope\)/, undefined, { ...penv, OB1_TRIGGER_KEY: cap });
      writeFileSync(join(pdir, "example", "workflows", "Bad_Name.json"), PASSING_TEXT);
      await refuses("a file not named as a workflow file is refused", file1, /plugins\/example\/workflows\/Bad_Name\.json: is not named as a workflow file is/);
      rmSync(join(pdir, "example", "workflows", "Bad_Name.json"));
      symlinkSync(join(pdir, "other", "workflows", "one-thought.json"), join(pdir, "example", "workflows", "linked.json"));
      await refuses("a workflow file that is a link is refused, unread", file1, /plugins\/example\/workflows\/linked\.json: is not a regular file$/);
      rmSync(join(pdir, "example", "workflows", "linked.json"));
      writeFileSync(join(pdir, "example", "workflows", "two.json"), PASSING_TEXT);
      await refuses("two files of one name and trigger path are refused", file1, /plugins\/example\/workflows\/two\.json: workflow: its trigger's path \(example\/one-thought\) is plugins\/example\/workflows\/one-thought\.json's too.*two\.json: workflow: its name \(example: one thought\)/);
      rmSync(join(pdir, "example", "workflows", "two.json"));
      // What the templates' rules still hold beside a plugin's: one key in two credentials, a credential's name, a workflow's name, a plugin credential's id.
      const said = async (run: () => Promise<unknown>) => { try { await run(); return ""; } catch (e) { heard.push((e as Error).message); return (e as Error).message; } };
      expect("two plugins given one run key are refused", /plugins example and other are given one run key in OB1_RUN_KEYS: each plugin's is its own/.test(await said(() => prun({ ...penv, OB1_RUN_KEYS: `example=${keyX} other=${keyX}` }, "example,other"))));
      const short = "s".repeat(10);
      expect("and so are two given one short key, which the rule for a key in two credentials does not read", /plugins example and other are given one run key/.test(await said(() => prun({ ...penv, MCP_ACCESS_KEYS: `${penv.MCP_ACCESS_KEYS},short:run:${hashKey(short)}`, OB1_RUN_KEYS: `example=${short} other=${short}` }, "example,other"))) && sharedSecrets([{ name: "a", type: "httpHeaderAuth", data: { value: short } }, { name: "b", type: "httpHeaderAuth", data: { value: short } }]).length === 0);
      writeFileSync(templateCreds, JSON.stringify([{ id: "ob1inboundRun001", name: "inbound", type: "httpHeaderAuth", data: { name: "x-n8n-run-key", value: "${N8N_WEBHOOK_KEY}" } }]));
      expect("the trigger key reused as a template's inbound key is refused", /credentials "OB1 run trigger" and "inbound" hold the same secret/.test(await said(() => prun({ ...penv, N8N_WEBHOOK_KEY: trigger }, "example", { credentials: [templateCreds] }))));
      writeFileSync(templateCreds, JSON.stringify([{ id: "ob1inboundRun001", name: "OB1 run — example", type: "httpHeaderAuth", data: { name: "x-n8n-run-key", value: "${N8N_WEBHOOK_KEY}" } }]));
      expect("a credential file's credential named as a plugin's is refused", /check\.plugin-creds\.json: credential "OB1 run — example" is named as provisioning names the credentials it makes for plugin workflows/.test(await said(() => prun({ ...penv, N8N_WEBHOOK_KEY: "w".repeat(40) }, "example", { credentials: [templateCreds] }))));
      for (const name of ["OB1 run — imports", "OB1 plugin crm — Linear", TRIGGER_CREDENTIAL_NAME]) {
        writeFileSync(templateCreds, JSON.stringify([{ id: "ob1inboundRun001", name, type: "httpHeaderAuth", data: { name: "x-n8n-run-key", value: "${N8N_WEBHOOK_KEY}" } }]));
        expect(`a credential file's credential named ${name} is refused whatever the plugins are, and with none named: it would be unloaded as a plugin's on the run after`, /is named as provisioning names the credentials it makes for plugin workflows, and would be unloaded as one/.test(await said(() => provision(opts({ ...base, ...file(), N8N_WEBHOOK_KEY: "w".repeat(40) }, { credentials: [templateCreds] })))));
      }
      for (const name of ["OB1 run — example", TRIGGER_CREDENTIAL_NAME, "OB1 run — example "]) {
        writeFileSync(templateCreds, JSON.stringify([{ id: "ob1vendorOpt0001", name, optional: true, type: "linearApi", data: { apiKey: "${NOT_SET}" } }]));
        expect(`an optional credential named ${JSON.stringify(name)} whose value is unset is refused, not skipped: skipped, its name would be deleted from n8n under the plugin's workflow`, /is named as provisioning names the credentials it makes for plugin workflows/.test(await said(() => prun(penv, "example", { credentials: [templateCreds] }))));
      }
      writeFileSync(templateCreds, JSON.stringify([{ id: "ob1inboundRun001", name: "${CRED_NAME}", type: "httpHeaderAuth", data: { name: "x-n8n-run-key", value: "${N8N_WEBHOOK_KEY}" } }]));
      expect("a credential file's credential whose name the env fills to a plugin's is refused", /credential "OB1 run — example" is named as provisioning names the credentials it makes for plugin workflows/.test(await said(() => prun({ ...penv, N8N_WEBHOOK_KEY: "w".repeat(40), CRED_NAME: "OB1 run — example" }, "example", { credentials: [templateCreds] }))));
      const tfile = join(pdir, "template.json");
      writeFileSync(tfile, JSON.stringify({ name: "example: one thought", nodes: [{ id: "t1", name: "x" }], connections: {}, settings: {} }));
      expect("a template of a plugin workflow's name is refused", /plugins\/example\/workflows\/one-thought\.json: its name \(example: one thought\) is a template's too/.test(await said(() => prun(penv, "example", { workflows: [tfile] }))));
      writeFileSync(tfile, JSON.stringify({ name: "Template", nodes: [{ id: "t1", name: "x", credentials: { httpHeaderAuth: { id: "ob1run:example" } } }], connections: {}, settings: {} }));
      expect("a template that names a plugin's credential is refused: it is no template's to name", /node "x" names credential ob1run:example, which no credential template declares/.test(await said(() => prun(penv, "example", { workflows: [tfile] }))));
      const instance = join(pdir, `inst${PER_PIPELINE}`);
      writeFileSync(instance, JSON.stringify({ name: "{{pipeline}}: one thought", nodes: [{ id: "i1", name: "x" }], connections: {}, settings: {} }));
      expect("a per-pipeline template's instance of a plugin workflow's name is refused too", /plugins\/example\/workflows\/one-thought\.json: its name \(example: one thought\) is a template's too/.test(await said(() => prun(penv, "example", { workflows: [instance], pipelines: [{ name: "example", system: "example", scope: "example:x", emitter: ["bun", "a.ts"], everyHours: 6, network: [] }] }))));
      rmSync(instance);
      rmSync(tfile);
      expect("none of those wrote anything", before() === untouched);
      expect(`no refusal holds a key (${heard.length} heard)`, heard.length >= 25 && heard.every((text) => text !== "" && [keyX, keyY, trigger, cap, wr, "v".repeat(40), "z".repeat(64)].every((secret) => !text.includes(secret))));
      const runPin = { allowedHttpRequestDomains: "domains", allowedDomains: "run.ob1.internal" };
      const runCred = (brainScope: string, value: string, data: Record<string, unknown>) => ({ name: "r", type: "httpHeaderAuth", brainScope, data: { name: "x-brain-key", value, ...data } });
      expect("the brain-key rule takes run for a plugin's run credential alone", throws(() => checkBrainKey(runCred("run", keyX, runPin), penv), /declares brainScope run — a workflow's brain credential is capture or read/) && throws(() => checkBrainKey(runCred("capture", cap, runPin), penv, true), /is a plugin's run credential and declares brainScope capture/) && !throws(() => checkBrainKey(runCred("run", keyX, runPin), penv, true), /./));
      expect("a plugin's run credential is pinned to the run listener, and a template's brain credential to the main one: neither pin is taken for the other", throws(() => checkBrainKey(runCred("run", keyX, {}), penv, true), /a plugin's run credential is pinned to the REST core's run listener alone: .*"allowedDomains": "run\.ob1\.internal"/) && throws(() => checkBrainKey(runCred("run", keyX, pin), penv, true), /run listener alone.*allowedDomains "api"\)/) && throws(() => checkBrainKey(runCred("capture", cap, runPin), penv), /a brain credential is pinned to the REST core's host alone: .*"allowedDomains": "api".*allowedDomains "run\.ob1\.internal"\)/) && BRAIN_HOST === "api" && brainPinProblem(runCred("run", keyX, runPin), true) === undefined && brainPinProblem(runCred("capture", cap, pin)) === undefined);

      // A declared outside credential, pinned in n8n to its one outside host, loads with the workflow that names it.
      writeFileSync(exampleFile, JSON.stringify(keepsEveryRule("example")));
      await prun(penv, "example", {}, withCredentials(vendor(pinnedTo("api.vendor.example"))));
      const outsideName = outsideCredentialName("example", "exampleVendorKey");
      expect("an outside credential pinned to its outside host loads, pinned, and its node names it by n8n's id", JSON.stringify(f.s.credBodies.get(outsideName)) === JSON.stringify({ name: "OB1 plugin example — exampleVendorKey", type: "httpHeaderAuth", data: { name: "x-api-key", value: "v".repeat(40), allowedHttpRequestDomains: "domains", allowedDomains: "api.vendor.example" } }) && JSON.stringify(credOf(held("example: one thought")?.[1], "Ask the vendor")) === JSON.stringify({ id: credId(outsideName), name: outsideName }));
      // Two plugins that each declare an outside credential under one id: each workflow gets its own plugin's.
      const otherFile = join(pdir, "other", "workflows", "one-thought.json");
      writeFileSync(otherFile, JSON.stringify(keepsEveryRule("other", { id: "exampleVendorKey", host: "api.other.example" })));
      const otherVendor = [{ id: "exampleVendorKey", name: "Other vendor", type: "httpHeaderAuth", data: { name: "x-api-key", value: "${OTHER_VENDOR_KEY}", ...pinnedTo("api.other.example") } }];
      await prun({ ...penv, OTHER_VENDOR_KEY: "o".repeat(40) }, "example,other", {}, (p) => p.map((x) => (x.plugin === "example" ? { ...x, credentials: vendor(pinnedTo("api.vendor.example")) } : x.plugin === "other" ? { ...x, credentials: otherVendor } : x)));
      const otherOutside = outsideCredentialName("other", "exampleVendorKey");
      expect("two plugins' outside credentials of one id stay apart: each workflow names its own plugin's", credOf(held("example: one thought")?.[1], "Ask the vendor")?.id === credId(outsideName) && credOf(held("other: one thought")?.[1], "Ask the vendor")?.id === credId(otherOutside) && credId(outsideName) !== credId(otherOutside) && f.s.credBodies.get(otherOutside)?.data.allowedDomains === "api.other.example" && credOf(held("other: one thought")?.[1], "Fetch the input")?.id === credId(runCredentialName("other")));
      writeFileSync(otherFile, JSON.stringify(keepsEveryRule("other", null)));
      // A credential a loaded plugin declares no longer goes; a plugin turned off loses its outside credential with its run key's.
      writeFileSync(exampleFile, PASSING_TEXT);
      f.s.creds.set("own", "My own key");
      f.s.deletedCreds.length = 0;
      const undeclared = await prun(penv, "example");
      expect(`an outside credential its loaded plugin declares no longer is deleted, and a turned-off plugin's with its run key's (${f.s.deletedCreds.sort().join(",")})`, f.s.deletedCreds.sort().join() === [otherOutside, outsideName, runCredentialName("other")].sort().join() && undeclared.steps.includes(`deleted credential "${outsideName}": its plugin declares it no longer`) && undeclared.steps.includes(`deleted credential "${otherOutside}": its plugin is not in OB1_PLUGINS`) && f.s.creds.has("own"));
      expect("a credential's plugin is read from the names provisioning gives, and from no other", pluginOfCredential("OB1 run — job-hunt") === "job-hunt" && pluginOfCredential("OB1 plugin job-hunt — vendorKey") === "job-hunt" && [TRIGGER_CREDENTIAL_NAME, "OB1 run — ", "OB1 run — Not A Plugin", "OB1 run — a b", "OB1 plugin job-hunt — ", "OB1 plugin job-hunt", "My own key", "x OB1 run — job-hunt", "OB1 brain — capture key"].every((name) => pluginOfCredential(name) === undefined));
      const flowOf = { plugin: "example", file: "plugins/example/workflows/one-thought.json", workflow: JSON.parse(PASSING_TEXT) };
      const placed = placeCredentials(flowOf, new Map([["ob1trigger", { id: "c-t", name: "T" }], ["ob1run:example", { id: "c-r", name: "R" }]]));
      expect("a workflow's credentials are placed from the map it is given, and an id the map lacks is refused, not loaded as it stands", JSON.stringify(placed.nodes.map((x: any) => x.credentials?.httpHeaderAuth ?? null)) === JSON.stringify([{ id: "c-t", name: "T" }, { id: "c-r", name: "R" }, { id: "c-r", name: "R" }, null]) && throws(() => placeCredentials(flowOf, new Map([["ob1trigger", { id: "c-t", name: "T" }]])), /one-thought\.json: node "Fetch the input" names credential "ob1run:example", which provisioning made no credential of plugin example for/) && throws(() => placeCredentials(flowOf, undefined), /names credential "ob1trigger"/));
      // The declaration's word on a file (SMD-5503). `text` is the whole of workflows.json, or null for none.
      const underDeclaration = (text: string | null, workflow: any = JSON.parse(PASSING_TEXT)) => {
        const at = join(pdir, "example", DECLARATIONS_FILE);
        if (text === null) rmSync(at); else writeFileSync(at, text);
        if (workflow === null) rmSync(exampleFile); else writeFileSync(exampleFile, JSON.stringify(workflow));
        try { planPluginWorkflows(pluginsIn(pdir, "example"), penv); return ""; } catch (e) { return (e as Error).message; } finally { declares("example", ["one-thought"]); writeFileSync(exampleFile, PASSING_TEXT); }
      };
      const retrying = () => { const w = JSON.parse(PASSING_TEXT); w.nodes[2].retryOnFail = true; return w; };
      expect("a declared workflow is taken", underDeclaration('{ "one-thought": {} }') === "");
      expect("one with no declaration is refused, in an empty file and with none", /workflows\/one-thought\.json: is not declared/.test(underDeclaration("{}")) && /is not declared/.test(underDeclaration(null)));
      expect("a declared workflow with no file is refused, beside one that has its file and alone", /declares workflow "gone", which has no file/.test(underDeclaration('{ "one-thought": {}, "gone": {} }')) && /declares workflow "one-thought", which has no file/.test(underDeclaration('{ "one-thought": {} }', null)));
      expect("its execution timeout is held to its declared deadline", /past the declaration's deadline of 19 s/.test(underDeclaration('{ "one-thought": { "deadlineSeconds": 19 } }')) && underDeclaration('{ "one-thought": { "deadlineSeconds": 20 } }') === "");
      const lasting = (s: number) => { const w = JSON.parse(PASSING_TEXT); w.settings.executionTimeout = s; return w; };
      expect("and to 30 s where it declares none", /past the declaration's deadline of 30 s/.test(underDeclaration('{ "one-thought": {} }', lasting(31))) && underDeclaration('{ "one-thought": {} }', lasting(30)) === "");
      writeFileSync(join(pdir, "example", "workflows", "Misnamed.json"), PASSING_TEXT);
      const misnamed = underDeclaration('{ "one-thought": {} }');
      rmSync(join(pdir, "example", "workflows", "Misnamed.json"));
      expect(`a file misnamed is refused for its name, once (${misnamed.slice(0, 200)})`, /Misnamed\.json: is not named as a workflow file is/.test(misnamed) && !/is not declared/.test(misnamed));
      expect("its nodes may retry only where it is declared idempotent", /its declaration is not idempotent/.test(underDeclaration('{ "one-thought": {} }', retrying())) && underDeclaration('{ "one-thought": { "idempotent": true } }', retrying()) === "");
      const broken = underDeclaration("{ one-thought }", retrying());
      expect(`declarations that are not JSON are refused, and nothing is said of the files that rests on them (${broken.slice(0, 200)})`, /plugins\/example\/workflows\.json: is not JSON/.test(broken) && !/is not declared|not idempotent/.test(broken));
      expect("an unsound declaration is said for a plugin with no file, and is not taken for one that says its workflow is not idempotent", /its deadlineSeconds is not a whole number/.test(underDeclaration('{ "one-thought": { "deadlineSeconds": 0 } }', null)) && !/not idempotent/.test(underDeclaration('{ "one-thought": { "deadlineSeconds": 0, "idempotent": true } }', retrying())));
      expect("the declarations of a plugin not enabled are not read, so one that cannot be read stops no run", pluginsIn(pdir, "example").map((p) => `${p.plugin}:${p.declared.names?.join("+")}`).join() === "bare:,example:one-thought,other:");
      expect("a plugin not enabled is not refused for its declarations", (() => { writeFileSync(join(pdir, "other", DECLARATIONS_FILE), "{"); try { return !throws(() => planPluginWorkflows(pluginsIn(pdir, "example"), penv), /./); } finally { declares("other", ["one-thought"]); } })());
      rmSync(join(pdir, "example", DECLARATIONS_FILE)); symlinkSync(join(pdir, "other", DECLARATIONS_FILE), join(pdir, "example", DECLARATIONS_FILE));
      expect("declarations that are a link are refused", throws(() => planPluginWorkflows(pluginsIn(pdir, "example"), penv), /plugins\/example\/workflows\.json: is not a regular file[^;]*$/) && !throws(() => planPluginWorkflows(pluginsIn(pdir, "other"), penv), /./));
      rmSync(join(pdir, "example", DECLARATIONS_FILE)); declares("example", ["one-thought"]);
      expect("a plugin listed twice is refused", throws(() => planPluginWorkflows([...pluginsIn(pdir, "example"), ...pluginsIn(pdir, "example")], penv), /plugin example is listed twice/));

      reset();
      // A credential's call n8n refuses, its answer quoting what it was sent. The error says the call and its status and
      // leaves the answer out, on a create and on a patch; and no plugin's workflow is loaded, which the run's account says.
      const leftOut = (call: string, name: string) => `${call} → 400 (the rest of n8n's answer is left out: it holds part of what credential "${name}" holds)`;
      const notFinished = (count: number, failures: string, rest = ", and unloaded nothing", held = true) => `the plugins' part of the run did not finish, ${count} failure(s) — ${failures} — the rest of the run was done${rest}${held ? "; no plugin's credential was deleted, as a workflow still published may name one: a run with no failure before that step deletes those no longer needed" : ""}`;
      const noCredentials = (why: string, rest?: string) => notFinished(1, `the plugins' credentials could not be made and put in place, so none of their 1 workflow(s) was loaded: ${why}`, rest);
      const tookOff = (name: string, unread = false) => `: unpublished "${name}": ${unread ? "what n8n holds of it could not be read back" : "n8n does not hold its settings as its file gives them"}`;
      const stillServing = " — it was published before this run and is still, with what this run wrote: n8n applies a write with no publish";
      const anyId = (message: string) => message.replace(/(workflows|credentials)\/[\w-]+/g, "$1/ID");
      f.s.credentialRefuses = "*";
      const echoed = await said(() => prun(penv, "example"));
      f.s.credentialRefuses = "";
      expect(`an error from a credential's create leaves out an answer that quotes it (${echoed.slice(0, 160)})`, echoed === noCredentials(leftOut("POST /api/v1/credentials", "OB1 run trigger")) && f.s.creds.size === 0);
      await prun(penv, "example");
      f.s.credentialRefuses = "*";
      const patched = await said(() => prun(penv, "example"));
      f.s.credentialRefuses = "";
      expect(`and so does an error from its patch (${patched.slice(0, 160)})`, patched === noCredentials(leftOut(`PATCH /api/v1/credentials/${credId(TRIGGER_CREDENTIAL_NAME)}`, "OB1 run trigger")));
      // The answer is kept where it holds nothing the credential keeps secret, so n8n's reason for a refusal is not lost.
      const answered = (answer: string, value = keyX, how = "400") => credentialCallError(`POST /api/v1/credentials → ${how}: ${answer}`, { name: "c", data: { name: "x-brain-key", value, allowedHttpRequestDomains: "domains", allowedDomains: "api" } });
      const reason = `{"message":"request.body.data is not allowed to have the additional property \\"allowedDomains\\" (x-brain-key, domains, api)"}`;
      expect("a credential call's error keeps an answer that holds nothing secret, a setting's value included", answered(reason) === `POST /api/v1/credentials → 400: ${reason}` && answered("<html>a front's sign-in page</html>", keyX, "200, not JSON") === "POST /api/v1/credentials → 200, not JSON: <html>a front's sign-in page</html>" && credentialCallError("fetch failed", { name: "c", data: { value: keyX } }) === "fetch failed");
      // The one-key rule reads a header's name as a setting, as it did before plugins' workflows loaded here.
      expect("a header's name is no secret to the one-key rule", sharedSecrets([{ name: "one", type: "httpHeaderAuth", data: { name: "x-one", value: keyX } }, { name: "two", type: "httpHeaderAuth", data: { name: keyX, value: keyY } }]).length === 0);
      const varied = "Zq7-secretTriggerKey-0123456789-abcdefghij";
      const errorOf = (answer: string, c: { type?: string; data: Record<string, unknown> }) => credentialCallError(`POST /api/v1/credentials → 400: ${answer}`, { name: "c", ...c });
      const out = leftOut("POST /api/v1/credentials", "c");
      expect("and leaves out one that holds a secret: as given, as JSON spells it, or cut short at the answer's end", answered(`you sent ${keyX}`) === out && answered(`you sent ${keyX.slice(0, 20)}`) === out && answered(`"value":"quo\\"ted-and-long"`, `quo"ted-and-long`) === out && answered(`<html>${keyX}</html>`, keyX, "200, not JSON") === `POST /api/v1/credentials → 200, not JSON (the rest of n8n's answer is left out: it holds part of what credential "c" holds)` && answered(`you sent ${varied.slice(0, 5)}`, varied) === out && answered(`you sent ${varied.slice(0, 3)}`, varied) !== out);
      expect("and one that holds eight characters of a secret in a row, in any letter case, escaped twice over or with %XX for a character", ["QUITESECRETLETTERSONLY", varied.slice(-30), `x ${varied.slice(10, 18)} y`, JSON.stringify(JSON.stringify({ value: `Zq"s3cretTriggerKey` })), encodeURIComponent(`Zq"s3cret TriggerKey`)].every((answer, at) => errorOf(`${answer} was sent`, { data: { value: at === 0 ? "QuiteSecretLettersOnly" : at < 3 ? varied : at === 3 ? `Zq"s3cretTriggerKey` : `Zq"s3cret TriggerKey` } }) === out) && errorOf(`${JSON.stringify('a"b"c"d"e"f')} was sent`, { data: { value: 'a"b"c"d"e"f' } }) === out && errorOf(`${encodeURIComponent("k1 k2 k3 k4 k5")} was sent`, { data: { value: "k1 k2 k3 k4 k5" } }) === out && errorOf(`has ${varied.slice(10, 17)} in it`, { data: { value: varied } }) !== out);
      expect("a number is a value too, a name is one but in a header's or a query's credential, and a value under four characters hides no answer", errorOf("token 1234567890 is not one", { data: { token: 1234567890 } }) === out && errorOf("no account account-name-long", { type: "linearApi", data: { name: "account-name-long" } }) === out && errorOf("no header x-brain-key-long", { type: "httpHeaderAuth", data: { name: "x-brain-key-long", value: varied } }) !== out && errorOf("region u is unknown", { data: { region: "u", apiKey: varied } }) !== out && errorOf("host api-host-long is not allowed", { type: "linearApi", data: { apiKey: varied, allowedHttpRequestDomains: "domains", allowedDomains: "api-host-long" } }) !== out && errorOf("zone abc is unknown", { data: { zone: "abc" } }) !== out && errorOf("zone abcd is unknown", { data: { zone: "abcd" } }) === out && answered(`you sent ${varied.slice(0, 4)}`, varied) === out);
      // A plugin's credential n8n refuses costs the templates nothing: theirs are made and loaded as before.
      reset();
      writeFileSync(templateCreds, JSON.stringify([{ id: "ob1inboundRun001", name: "inbound", type: "httpHeaderAuth", data: { name: "x-n8n-run-key", value: "${N8N_WEBHOOK_KEY}" } }]));
      const plain = join(pdir, "plain-template.json");
      writeFileSync(plain, JSON.stringify({ name: "Plain template", nodes: [{ id: "p1", name: "x", credentials: { httpHeaderAuth: { id: "ob1inboundRun001" } } }], connections: {}, settings: {} }));
      f.s.credentialRefuses = TRIGGER_CREDENTIAL_NAME;
      const apart = await said(() => prun({ ...penv, N8N_WEBHOOK_KEY: "w".repeat(40) }, "example", { credentials: [templateCreds], workflows: [plain] }));
      f.s.credentialRefuses = "";
      expect(`a plugin's credential n8n refuses leaves the templates loaded (${apart.slice(0, 120)}; ${f.s.events.join(", ")})`, apart === noCredentials(leftOut("POST /api/v1/credentials", "OB1 run trigger")) && published("Plain template") && credId("inbound") !== undefined && held("example: one thought") === undefined);
      rmSync(plain);
      // A run that names plugins, on a brain with nothing to tell a plugin's workflow by, lists n8n's workflows no more often than a run that names none.
      reset(); f.s.listings = 0;
      await provision(opts({ ...base, ...file() }));
      const listed = f.s.listings; f.s.listings = 0;
      await provision(opts({ ...base, ...file() }, { plugins: [{ plugin: "bare", enabled: true, files: [], declared: declaredWorkflows(null) }] }));
      expect(`a run with no plugin workflow, credential or file to tell by asks n8n for its workflows as often as one that names no plugins (${listed}, ${f.s.listings})`, listed === 1 && f.s.listings === 1);
      reset();
      const bare = await prun({ ...base }, "bare");
      expect("an enabled plugin with no workflow needs no key and makes no credential", f.s.credBodies.size === 0 && !bare.steps.some((l) => /plugin workflows/.test(l)));
      await prun(penv, "example,other");
      expect("two enabled plugins' workflows load, each with its own run credential", published("example: one thought") && published("other: one thought") && credOf(held("other: one thought")?.[1], "Fetch the input")?.id === credId(runCredentialName("other")) && credOf(held("example: one thought")?.[1], "Fetch the input")?.id === credId(runCredentialName("example")) && credId(runCredentialName("other")) !== credId(runCredentialName("example")));
      // A template that only holds the text of a plugin credential's id, as a value and not a credential, loads as it
      // stands: the plugins' ids are not in the map the templates' text is swapped from.
      const quoting = join(pdir, "quoting.json");
      writeFileSync(quoting, JSON.stringify({ name: "Quoting", nodes: [{ id: "q1", name: "x", parameters: { a: "ob1trigger", b: "ob1run:example" } }], connections: {}, settings: {} }));
      await prun(penv, "example,other", { workflows: [quoting] });
      // n8n's ?name= gives every workflow whose name holds the one asked for: a template is loaded over its own
      // name alone, never over a longer one that n8n lists first.
      f.s.workflows.set("a-longer", { name: "Quoting, at length", nodes: [{ id: "operator-long", name: "x" }] });
      await prun(penv, "example,other", { workflows: [quoting] });
      expect("a template is not loaded over a workflow whose name only holds its own", f.s.workflows.get("a-longer")?.nodes[0].id === "operator-long" && [...f.s.workflows].filter(([, w]) => w.name === "Quoting").length === 1);
      f.s.workflows.delete("a-longer");
      expect("a template's text is not swapped for a plugin credential's id", JSON.stringify(held("Quoting")?.[1].nodes[0].parameters) === JSON.stringify({ a: "ob1trigger", b: "ob1run:example" }));
      rmSync(quoting);
      { const id = held("Quoting")?.[0] as string; f.s.workflows.delete(id); f.s.active.delete(id); }
      f.s.unpublished.length = 0; f.s.deletedCreds.length = 0;
      await provision(opts({ ...penv, ...file() }));
      expect("a run that names no plugins unloads none of theirs", f.s.unpublished.length === 0 && f.s.deletedCreds.length === 0 && published("other: one thought"));
      // A plugin taken out of OB1_PLUGINS: its workflows unpublished, its run credential deleted, the rest left. One made
      // by hand around its run credential goes with them, told by that credential alone, and so does one made around the
      // trigger key's, which is no workflow this run loads.
      f.s.workflows.set("hand", { name: "other: mine", nodes: [{ id: "operator-node", name: "x" }] }); f.s.active.add("hand");
      f.s.workflows.set("hand2", { name: "elsewhere: one thought", nodes: [{ id: "5b0e5502-0001-4e4c-8f20-000000000001", name: "x" }] }); f.s.active.add("hand2");
      plugin("odd", { "x.json": JSON.stringify({ name: "elsewhere: one thought", nodes: [{ id: "5b0e5502-0001-4e4c-8f20-000000000001", name: "x" }] }) });
      f.s.workflows.set("hand3", { name: "Made by hand", nodes: [{ id: "operator-node-3", name: "x", credentials: { httpHeaderAuth: { id: credId(runCredentialName("other")), name: "anything" } } }] }); f.s.active.add("hand3");
      f.s.workflows.set("hand4", { name: "Mine on the trigger key", nodes: [{ id: "operator-node-4", name: "x", credentials: { httpHeaderAuth: { id: credId(TRIGGER_CREDENTIAL_NAME), name: "anything" } } }] }); f.s.active.add("hand4");
      const off = await prun(penv, "example");
      expect(`a plugin taken out of OB1_PLUGINS has its workflows unpublished and its run credential deleted, a workflow made by hand on the trigger key's credential unpublished too, and nothing of the plugin still loaded (${f.s.unpublished.join(",")}; ${f.s.deletedCreds.join(",")})`, f.s.unpublished.sort().join() === "Made by hand,Mine on the trigger key,other: one thought" && f.s.deletedCreds.join() === "OB1 run — other" && published("example: one thought") && credId(TRIGGER_CREDENTIAL_NAME) !== undefined && off.steps.includes("unpublished \"other: one thought\": its plugin is not in OB1_PLUGINS") && off.steps.includes("unpublished \"Made by hand\": its plugin is not in OB1_PLUGINS") && off.steps.includes("unpublished \"Mine on the trigger key\": it names the trigger key's credential, and is no workflow this run loads") && off.steps.includes("deleted credential \"OB1 run — other\": its plugin is not in OB1_PLUGINS"));
      expect("a workflow under a plugin's name that names no credential of its, and one of a name a file gives under no name of its own plugin's, are left alone", f.s.active.has("hand") && f.s.active.has("hand2"));
      for (const id of ["hand", "hand2", "hand3", "hand4"]) { f.s.workflows.delete(id); f.s.active.delete(id); }
      rmSync(join(pdir, "odd"), { recursive: true, force: true });
      f.s.unpublished.length = 0; f.s.deletedCreds.length = 0;
      await prun(penv, "example");
      expect("a run that changes nothing unloads nothing", f.s.unpublished.length === 0 && f.s.deletedCreds.length === 0);
      // A workflow renamed in its file: the old one, told by the run credential it names, goes before the new one is published on its path.
      const renamed = JSON.parse(PASSING_TEXT); renamed.name = "example: a thought";
      writeFileSync(exampleFile, JSON.stringify(renamed));
      f.s.events.length = 0;
      const moved = await prun(penv, "example");
      expect(`a workflow renamed in its file has its old self unpublished before the new one is published (${f.s.events.join(", ")})`, f.s.events.join() === "unpublish example: one thought,publish example: a thought" && moved.steps.includes("unpublished \"example: one thought\": no workflow file of its plugin gives that name now"));
      // An n8n that does not hold a setting as the file gives it, lost or changed: the workflow is unpublished, though an
      // earlier run published it, and the refusal says which setting. The next run, on an n8n that holds them, publishes it.
      const notHeld = (name: string, settings: string, off = "it is loaded and not published") => `"${name}": n8n does not hold its settings as its file gives them (${settings}), so what n8n would keep of its runs is not what the rules read — ${off}`;
      const all6 = Object.keys(file1.settings);
      for (const [how, setting, lost] of [...all6.map((k) => ["forgets", k, k] as const), ["alters", "saveDataSuccessExecution", "saveDataSuccessExecution"] as const, ["forgets", "*", all6.join(", ")] as const]) {
        f.s[how] = setting;
        f.s.events.length = 0;
        const refused = await said(() => prun(penv, "example"));
        f.s[how] = "";
        expect(`a workflow whose setting n8n ${how} (${setting}) is unpublished, an earlier run's publishing undone (${refused.slice(0, 200)}; ${f.s.events.join(", ")})`, refused === notFinished(1, notHeld("example: a thought", lost), tookOff("example: a thought")) && f.s.events.join() === "unpublish example: a thought" && !published("example: a thought"));
        await prun(penv, "example");
        expect("and the next run publishes it again", published("example: a thought"));
      }
      // A value n8n gives back in another type is a setting changed: the file's 20 held as "20".
      f.s.alters = "executionTimeout"; f.s.altersTo = "20";
      const retyped = await said(() => prun(penv, "example"));
      f.s.alters = ""; f.s.altersTo = "all";
      expect(`a setting n8n gives back as text where the file gives a number is not held as given (${retyped.slice(0, 200)})`, retyped === notFinished(1, notHeld("example: a thought", "executionTimeout"), tookOff("example: a thought")));
      await prun(penv, "example");
      // A workflow this run makes is read back as one it replaces is, and left unpublished with no unpublish asked of n8n.
      const fresh = JSON.parse(PASSING_TEXT); fresh.name = "example: fresh"; fresh.nodes[0].parameters.path = "example/fresh";
      writeFileSync(join(pdir, "example", "workflows", "fresh.json"), JSON.stringify(fresh));
      f.s.forgets = "saveManualExecutions"; f.s.events.length = 0;
      const made = await said(() => prun(penv, "example"));
      f.s.forgets = "";
      expect(`a workflow just made whose setting n8n forgets is not published (${made.slice(0, 120)}; ${f.s.events.join(", ")})`, made === notFinished(2, `${notHeld("example: fresh", "saveManualExecutions")}; ${notHeld("example: a thought", "saveManualExecutions")}`, tookOff("example: a thought")) && f.s.events.join() === "unpublish example: a thought" && held("example: fresh") !== undefined && !published("example: fresh"));
      rmSync(join(pdir, "example", "workflows", "fresh.json"));
      await prun(penv, "example");
      // One the read-back took off in an earlier run is not published: nothing is asked of n8n, and nothing said to be unpublished.
      f.s.forgets = "saveExecutionProgress";
      await said(() => prun(penv, "example"));
      f.s.events.length = 0;
      const still = await said(() => prun(penv, "example"));
      f.s.forgets = "";
      expect(`a workflow already unpublished is not unpublished again by the read-back, nor said to be (${f.s.events.join(", ")})`, still === notFinished(1, notHeld("example: a thought", "saveExecutionProgress")) && f.s.events.length === 0);
      f.s.nameQueries = 0;
      await prun(penv, "example");
      expect(`a plugin's workflow is replaced by the id the listing gave, not looked up by its name again (${f.s.nameQueries})`, f.s.nameQueries === 0 && published("example: a thought"));
      // Where n8n will not unpublish it, the refusal says so and is not hidden; where what n8n holds cannot be read, the workflow is unpublished as one not held.
      f.s.forgets = "saveExecutionProgress"; f.s.unpublishFails = true;
      const stuck = await said(() => prun(penv, "example"));
      f.s.forgets = ""; f.s.unpublishFails = false;
      expect(`a workflow n8n will not unpublish is said to be still published (${stuck.slice(0, 300).slice(-120)})`, anyId(stuck) === notFinished(1, notHeld("example: a thought", "saveExecutionProgress", "it is loaded, and unpublishing it FAILED (POST /api/v1/workflows/ID/unpublish → 500: n8n will not): unpublish it in n8n")) && published("example: a thought"));
      f.s.readFails = true; f.s.events.length = 0;
      const unread = await said(() => prun(penv, "example"));
      f.s.readFails = false;
      expect(`a workflow whose settings cannot be read back is unpublished (${unread.slice(0, 200)})`, unread.replace(/workflows\/\w+ /, "workflows/ID ") === notFinished(1, `"example: a thought": what n8n holds of it could not be read back (GET /api/v1/workflows/ID → 503: busy), so its settings are not known to be its file's — it is loaded and not published`, tookOff("example: a thought", true)) && f.s.events.join() === "unpublish example: a thought");
      // Every workflow is read back, not the first alone, and one that fails keeps nothing else of the run from being done: the
      // other plugin's workflow is unpublished too, and a plugin taken out is unloaded. Its credential stays until a run
      // ends well: a run that failed cannot say no published workflow names one.
      plugin("third", { "one-thought.json": JSON.stringify(keepsEveryRule("third", null)) });
      const keyZ = "q".repeat(64);
      const three = { ...penv, MCP_ACCESS_KEYS: `${penv.MCP_ACCESS_KEYS},run-third:run:${hashKey(keyZ)}`, OB1_RUN_KEYS: `${penv.OB1_RUN_KEYS} third=${keyZ}` };
      await prun(three, "example,other,third");
      f.s.forgets = "saveExecutionProgress"; f.s.events.length = 0; f.s.deletedCreds.length = 0;
      const both = await said(() => prun(three, "example,other"));
      f.s.forgets = "";
      expect(`every workflow n8n lost a setting of is unpublished in one run, and the run's unpublishing is done all the same, with no credential deleted (${both.slice(0, 80)}; ${f.s.events.join(", ")}; ${f.s.deletedCreds.join(",")})`, both === notFinished(2, `${notHeld("example: a thought", "saveExecutionProgress")}; ${notHeld("other: one thought", "saveExecutionProgress")}`, `: unpublished "third: one thought": its plugin is not in OB1_PLUGINS; ${tookOff("example: a thought").slice(2)}; ${tookOff("other: one thought").slice(2)}`) && f.s.events.join() === "unpublish third: one thought,unpublish example: a thought,unpublish other: one thought" && f.s.deletedCreds.length === 0 && credId(runCredentialName("third")) !== undefined && !published("example: a thought") && !published("other: one thought"));
      const well = await prun(three, "example,other");
      expect(`and the next run, ending well, deletes the credential (${f.s.deletedCreds.join(",")})`, f.s.deletedCreds.join() === "OB1 run — third" && well.steps.includes("deleted credential \"OB1 run — third\": its plugin is not in OB1_PLUGINS"));
      // A workflow n8n will not publish keeps no other from loading, and the run says which.
      f.s.publishRefused = "example: a thought"; f.s.events.length = 0;
      const one = await said(() => prun(three, "example,other"));
      f.s.publishRefused = "";
      expect(`a workflow n8n will not publish is named, and the others load (${one.slice(0, 160)}; ${f.s.events.join(", ")})`, anyId(one) === notFinished(1, `"example: a thought": POST /api/v1/workflows/ID/publish → 500: n8n will not${stillServing}`) && f.s.events.join() === "publish other: one thought" && published("other: one thought"));
      // A workflow n8n will not unpublish strands no other: the next is unpublished, the loads go on, the failure is
      // kept for the run's end, and no credential is deleted while a published workflow may name one.
      await prun(three, "example,other,third");
      f.s.unpublishRefused = "other: one thought"; f.s.events.length = 0; f.s.deletedCreds.length = 0;
      const kept = await said(() => prun(three, "example"));
      f.s.unpublishRefused = "";
      expect(`a workflow n8n will not unpublish keeps no other from being unpublished or loaded, and no credential is deleted (${kept.slice(0, 200)}; ${f.s.events.join(", ")}; ${f.s.deletedCreds.join(",")})`, kept.replace(/workflows\/\w+\//, "workflows/ID/") === notFinished(1, `"other: one thought" could not be unpublished: POST /api/v1/workflows/ID/unpublish → 500: n8n will not`, ': unpublished "third: one thought": its plugin is not in OB1_PLUGINS') && f.s.events.join() === "unpublish third: one thought,publish example: a thought" && f.s.deletedCreds.length === 0 && published("other: one thought") && credId(runCredentialName("other")) !== undefined && credId(runCredentialName("third")) !== undefined);
      // A credential n8n will not delete keeps no other from being deleted, and is named.
      f.s.credentialDeleteRefuses = runCredentialName("other"); f.s.events.length = 0;
      const undeleted = await said(() => prun(three, "example"));
      f.s.credentialDeleteRefuses = "";
      expect(`a credential n8n will not delete is named, and the next is deleted (${undeleted.slice(0, 200)}; ${f.s.deletedCreds.join(",")})`, undeleted.replace(/credentials\/\w+ /, "credentials/ID ") === notFinished(1, `credential "OB1 run — other" could not be deleted: DELETE /api/v1/credentials/ID → 500: n8n will not`, ': unpublished "other: one thought": its plugin is not in OB1_PLUGINS; deleted credential "OB1 run — third": its plugin is not in OB1_PLUGINS', false) && f.s.deletedCreds.join() === "OB1 run — third" && credId(runCredentialName("other")) !== undefined);
      f.s.deletedCreds.length = 0;
      await prun(three, "example");
      expect(`and the next run deletes it (${f.s.deletedCreds.join(",")})`, f.s.deletedCreds.join() === "OB1 run — other");
      // Where n8n will not list its workflows, no plugin's workflow is unloaded or loaded and no credential written or
      // deleted: what a listing would have told is not known.
      await prun(three, "example,other");
      f.s.listings = 0; f.s.listingFailsAfter = 1; f.s.events.length = 0; f.s.deletedCreds.length = 0; f.s.credBodies.clear();
      const unlisted = await said(() => prun(three, "example"));
      f.s.listingFailsAfter = Infinity;
      expect(`a listing n8n refuses leaves the plugins' part undone, and said (${unlisted.slice(0, 220)}; ${f.s.events.join(", ")})`, unlisted === notFinished(1, "n8n's workflows could not be listed, so no plugin's workflow was unloaded or loaded: GET /api/v1/workflows?limit=250 → 503: busy") && f.s.events.length === 0 && f.s.deletedCreds.length === 0 && f.s.credBodies.size === 0 && published("other: one thought"));
      // Two credentials in n8n under one name a run writes: the one it does not write is deleted, and a workflow that
      // names either is told as the plugin's.
      await prun(three, "example");
      const firstRun = credId(runCredentialName("example")) as string;
      f.s.creds.set("dup", runCredentialName("example"));
      f.s.workflows.set("ondup", { name: "On the first of two", nodes: [{ id: "operator-dup", name: "x", credentials: { httpHeaderAuth: { id: firstRun, name: "anything" } } }] }); f.s.active.add("ondup");
      f.s.deletedCreds.length = 0; f.s.unpublished.length = 0;
      const two = await prun(three, "example");
      expect(`of two credentials under one name the one not written is deleted, and a workflow on it unpublished (${f.s.deletedCreds.join(",")}; ${f.s.unpublished.join(",")}; ${[...f.s.creds].filter(([, name]) => name === runCredentialName("example")).map(([id]) => id).join(",")})`, f.s.deletedCreds.join() === "OB1 run — example" && [...f.s.creds].filter(([, name]) => name === runCredentialName("example")).length === 1 && credId(runCredentialName("example")) === credOf(held("example: a thought")?.[1], "Fetch the input")?.id && f.s.unpublished.join() === "On the first of two" && two.steps.includes("deleted credential \"OB1 run — example\": n8n held two credentials of that name, and this run writes the other") && published("example: a thought"));
      f.s.workflows.delete("ondup");
      // Two workflows that trade trigger paths: each is unpublished before either is published, so neither finds its
      // new path held.
      await prun(penv, "example");
      const second = JSON.parse(PASSING_TEXT); second.name = "example: second"; second.nodes[0].parameters.path = "example/second";
      const secondFile = join(pdir, "example", "workflows", "second.json");
      writeFileSync(secondFile, JSON.stringify(second));
      await prun(penv, "example");
      const traded = [JSON.parse(readFileSync(exampleFile, "utf8")), JSON.parse(JSON.stringify(second))];
      [traded[0].nodes[0].parameters.path, traded[1].nodes[0].parameters.path] = ["example/second", "example/one-thought"];
      writeFileSync(exampleFile, JSON.stringify(traded[0])); writeFileSync(secondFile, JSON.stringify(traded[1]));
      f.s.events.length = 0;
      let tradeSteps: string[] = ["not run"];
      const trade = await said(async () => { tradeSteps = (await prun(penv, "example")).steps; });
      expect(`two workflows that trade trigger paths both load, and neither is said to be unpublished (${trade.slice(0, 160)}; ${f.s.events.join(", ")})`, trade === "" && !tradeSteps.some((l) => /^unpublished |^not run$/.test(l)) && f.s.events.join() === "unpublish example: a thought,unpublish example: second,publish example: a thought,publish example: second" && published("example: a thought") && published("example: second"));
      f.s.events.length = 0;
      await prun(penv, "example");
      expect(`and a run that moves no path unpublishes nothing (${f.s.events.join(", ")})`, f.s.events.join() === "publish example: a thought,publish example: second");
      // A workflow unpublished for its path's change whose load then fails is said in the run's account, not left unsaid.
      const elsewhere = JSON.parse(readFileSync(secondFile, "utf8")); elsewhere.nodes[0].parameters.path = "example/elsewhere";
      writeFileSync(secondFile, JSON.stringify(elsewhere));
      f.s.publishRefused = "example: second";
      const unmoved = await said(() => prun(penv, "example"));
      f.s.publishRefused = "";
      expect(`a workflow unpublished for its path's change and not loaded is in the failed run's account (${unmoved.slice(0, 400).slice(-260)})`, unmoved.replace(/workflows\/\w+\//, "workflows/ID/") === notFinished(1, `"example: second": POST /api/v1/workflows/ID/publish → 500: n8n will not`, ': unpublished "example: second": its trigger\'s path changes, and it was not published again') && !published("example: second"));
      await prun(penv, "example");
      expect("and the next run publishes it on its new path", published("example: second"));
      rmSync(secondFile);
      rmSync(join(pdir, "third"), { recursive: true, force: true });
      await prun(penv, "example");
      // Two workflows in n8n under one name the run loads, the second made around the trigger key's credential: the
      // plugin's own is replaced, and the other, which shows as a plugin's, is unpublished and said.
      f.s.workflows.set("zz-twin", { name: "example: a thought", nodes: [{ id: "operator-twin", name: "x", credentials: { httpHeaderAuth: { id: credId(TRIGGER_CREDENTIAL_NAME), name: "anything" } } }] }); f.s.active.add("zz-twin");
      f.s.events.length = 0;
      const twin = await prun(penv, "example");
      expect(`a second workflow under a loaded workflow's name is unpublished, and said (${f.s.events.join(", ")})`, f.s.events.join() === "unpublish example: a thought,publish example: a thought" && !f.s.active.has("zz-twin") && published("example: a thought") && held("example: a thought")?.[1].nodes.length === 4 && twin.steps.includes("unpublished \"example: a thought\": it is a second workflow of that name that shows as a plugin's, and not the one this run loads the file into"));
      f.s.events.length = 0;
      const twinAgain = await prun(penv, "example");
      expect(`and once unpublished it is not unpublished again (${f.s.events.join(", ")})`, f.s.events.join() === "publish example: a thought" && !twinAgain.steps.some((l) => l.startsWith("unpublished ")));
      f.s.active.add("zz-twin"); f.s.unpublishRefused = "example: a thought";
      const twinStuck = await said(() => prun(penv, "example"));
      f.s.unpublishRefused = "";
      expect(`a second workflow of the name n8n will not unpublish is not said to be unpublished (${twinStuck.slice(0, 200)})`, anyId(twinStuck) === notFinished(1, `"example: a thought" could not be unpublished: POST /api/v1/workflows/ID/unpublish → 500: n8n will not`) && f.s.active.has("zz-twin"));
      f.s.active.delete("zz-twin"); f.s.workflows.delete("zz-twin");
      // An operator's own published workflow of the name, beside the plugin's own, shows no sign of a plugin's: it
      // is not touched, and the run says nothing of it.
      f.s.workflows.set("zz-theirs", { name: "example: a thought", nodes: [{ id: "operator-theirs", name: "x" }] }); f.s.active.add("zz-theirs");
      f.s.events.length = 0;
      const besideTheirs = await prun(penv, "example");
      expect(`an operator's own published workflow of the name is left as it is beside the plugin's own (${f.s.events.join(", ")})`, f.s.active.has("zz-theirs") && f.s.workflows.get("zz-theirs")?.nodes.length === 1 && f.s.events.join() === "publish example: a thought" && !besideTheirs.steps.some((l) => l.startsWith("unpublished ")));
      f.s.workflows.delete("zz-theirs"); f.s.active.delete("zz-theirs");
      // n8n lists by its ids, which fall as they may. An operator's own workflow of the name, listed first, is not the
      // one replaced while the plugin's own names its credential: that one is, and a draft is left as it is.
      const own = held("example: a thought")?.[0] as string;
      f.s.workflows.set("a-draft", { name: "example: a thought", nodes: [{ id: "operator-draft", name: "x" }] });
      f.s.events.length = 0;
      const besideDraft = await prun(penv, "example");
      expect(`of two under a loaded name the one that names the plugin's credential is replaced, though n8n lists an operator's draft first (${f.s.workflows.get("a-draft")?.nodes.length} node(s); ${f.s.events.join(", ")})`, f.s.workflows.get("a-draft")?.nodes.length === 1 && !f.s.active.has("a-draft") && f.s.active.has(own) && f.s.events.join() === "publish example: a thought" && !besideDraft.steps.some((l) => l.startsWith("unpublished ")));
      for (const map of [f.s.workflows, f.s.paths, f.s.published]) map.delete("a-draft");
      // Of two that name the plugin's credential and carry the file's node ids, the published one is replaced: a copy
      // of the plugin's own, not published, that n8n lists first is left as it is.
      f.s.workflows.set("a-copy", JSON.parse(JSON.stringify(f.s.workflows.get(own))));
      f.s.events.length = 0;
      const besideCopy = await prun(penv, "example");
      expect(`of two alike under a loaded name the published one is replaced (${f.s.events.join(", ")})`, f.s.active.has(own) && !f.s.active.has("a-copy") && f.s.events.join() === "publish example: a thought" && !besideCopy.steps.some((l) => l.startsWith("unpublished ")));
      f.s.workflows.delete("a-copy");
      // The plugin turned off and on again, an operator's workflow of the name listed first: with the plugin's
      // credentials deleted in between, its own workflow is still found, by the file's node ids.
      f.s.workflows.set("a-own", { name: "example: a thought", nodes: [{ id: "operator-own-9", name: "x" }] });
      await prun({ ...base }, "");
      const backOn = await prun(penv, "example");
      expect(`a plugin turned off and on has its own workflow replaced, not an operator's of the name that n8n lists first (${f.s.workflows.get("a-own")?.nodes.length} node(s))`, f.s.workflows.get("a-own")?.nodes.length === 1 && f.s.active.has(own) && f.s.workflows.get(own)?.nodes.length === 4 && [...f.s.workflows].filter(([, w]) => w.name === "example: a thought").length === 2 && backOn.steps.includes("plugin workflows: 0 created, 1 replaced, 1 published, of example"));
      f.s.workflows.delete("a-own");
      // A workflow n8n holds under the name of one the run loads, with no sign of being the plugin's own, is an
      // operator's: none is replaced or unpublished, the file is not loaded, the others load, and the run fails at its
      // end naming the clash (SMD-5708). The trigger key's credential is no sign. An archived one is no clash.
      const neverFile = join(pdir, "example", "workflows", "never-loaded.json");
      { const w = JSON.parse(PASSING_TEXT); w.name = "example: never loaded"; w.nodes[0].parameters.path = "example/never"; writeFileSync(neverFile, JSON.stringify(w)); }
      const ofNever = () => [...f.s.workflows].filter(([, w]) => w.name === "example: never loaded").map(([id, w]) => `${id}:${w.nodes.length}:${f.s.active.has(id)}`).join();
      const clashOf = (many: boolean) => `"example: never loaded": n8n holds ${many ? "2 workflows" : "a workflow"} of that name, and ${many ? "none shows" : "it does not show"} as this plugin's own from an earlier run (${many ? "none names a credential of the plugin's or carries a node id of the file" : "it names no credential of the plugin's and carries no node id of the file"}) — nothing of ${many ? "them" : "it"} is changed and the file is not loaded: rename, archive or delete ${many ? "them" : "it"} in n8n, or give the file's workflow another name`;
      f.s.workflows.set("a-archived", { name: "example: never loaded", isArchived: true, nodes: [{ id: "operator-n1", name: "x" }] });
      f.s.workflows.set("b-first", { name: "example: never loaded", nodes: [{ id: "operator-n2", name: "x" }] }); f.s.active.add("b-first");
      f.s.workflows.set("c-second", { name: "example: never loaded", nodes: [{ id: "operator-n3", name: "x" }] });
      f.s.events.length = 0;
      const clashed = await said(() => prun(penv, "example"));
      expect(`an operator's workflows under a loaded name are left as they are, the file not loaded and the clash named (${ofNever()}; ${f.s.events.join(", ")}; ${clashed.slice(0, 200)})`, clashed === notFinished(1, clashOf(true)) && ofNever() === "a-archived:1:false,b-first:1:true,c-second:1:false" && f.s.events.join() === "publish example: a thought");
      for (const map of [f.s.workflows, f.s.published]) map.delete("c-second");
      f.s.workflows.set("b-first", { name: "example: never loaded", nodes: [{ id: "operator-n2", name: "x", credentials: { httpHeaderAuth: { id: credId(TRIGGER_CREDENTIAL_NAME), name: "anything" } } }] });
      const clashedOnTrigger = await said(() => prun(penv, "example"));
      expect(`and so is one made by hand on the trigger key's credential (${ofNever()}; ${clashedOnTrigger.slice(0, 160)})`, clashedOnTrigger === notFinished(1, clashOf(false)) && ofNever() === "a-archived:1:false,b-first:1:true");
      // Another plugin's credential is no sign of this one's.
      f.s.creds.set("c-of-other", runCredentialName("other"));
      f.s.workflows.set("b-first", { name: "example: never loaded", nodes: [{ id: "operator-n2", name: "x", credentials: { httpHeaderAuth: { id: "c-of-other", name: "anything" } } }] });
      const clashedOnAnothers = await said(() => prun(penv, "example"));
      expect(`and so is one on another plugin's credential (${ofNever()}; ${clashedOnAnothers.slice(0, 160)})`, clashedOnAnothers === notFinished(1, clashOf(false)) && ofNever() === "a-archived:1:false,b-first:1:true");
      f.s.creds.delete("c-of-other");
      f.s.workflows.delete("b-first"); f.s.active.delete("b-first");
      const besideArchived = await said(() => prun(penv, "example"));
      expect(`an archived workflow of the name is no clash: the file's is made beside it (${ofNever()}; ${besideArchived.slice(0, 120)})`, besideArchived === "" && /^a-archived:1:false,w\d+:4:true$/.test(ofNever()));
      rmSync(neverFile);
      await prun(penv, "example");
      for (const [id, w] of [...f.s.workflows]) if (w.name === "example: never loaded") { f.s.workflows.delete(id); f.s.active.delete(id); f.s.paths.delete(id); f.s.published.delete(id); }
      // A file whose nodes carry no id: a workflow n8n holds under its name with nodes of no id shares none with it.
      const noIdFile = join(pdir, "example", "workflows", "no-ids.json");
      { const w = JSON.parse(PASSING_TEXT); w.name = "example: no ids"; w.nodes[0].parameters.path = "example/no-ids"; for (const node of w.nodes) delete node.id; writeFileSync(noIdFile, JSON.stringify(w)); }
      f.s.workflows.set("b-noid", { name: "example: no ids", nodes: [{ name: "x" }] });
      const noIds = await said(() => prun(penv, "example"));
      expect(`a node with no id is no node id of the file (${noIds.slice(0, 160)})`, /"example: no ids": n8n holds a workflow of that name, and it does not show as this plugin's own/.test(noIds) && f.s.workflows.get("b-noid")?.nodes.length === 1);
      { const w = JSON.parse(readFileSync(noIdFile, "utf8")); for (const node of w.nodes) node.id = ""; writeFileSync(noIdFile, JSON.stringify(w)); }
      f.s.workflows.set("b-noid", { name: "example: no ids", nodes: [{ id: "", name: "x" }] });
      const blankIds = await said(() => prun(penv, "example"));
      expect(`nor is an id held as an empty string (${blankIds.slice(0, 160)})`, /"example: no ids": n8n holds a workflow of that name, and it does not show as this plugin's own/.test(blankIds) && f.s.workflows.get("b-noid")?.nodes.length === 1);
      rmSync(noIdFile); f.s.workflows.delete("b-noid");
      await prun(penv, "example");
      // A workflow renamed in its file to a name an operator's workflow holds: the clash keeps the new name from
      // loading, and the old self is left serving until it is settled.
      const asNamed = readFileSync(exampleFile, "utf8");
      { const w = JSON.parse(asNamed); w.name = "example: taken"; writeFileSync(exampleFile, JSON.stringify(w)); }
      f.s.workflows.set("b-taken", { name: "example: taken", nodes: [{ id: "operator-t1", name: "x" }] });
      f.s.events.length = 0;
      const renamedOntoClash = await said(() => prun(penv, "example"));
      expect(`a workflow renamed onto a name that clashes keeps its old self serving (${f.s.events.join(", ")}; ${renamedOntoClash.slice(0, 160)})`, /"example: taken": n8n holds a workflow of that name, and it does not show as this plugin's own/.test(renamedOntoClash) && f.s.events.length === 0 && published("example: a thought") && f.s.workflows.get("b-taken")?.nodes.length === 1);
      f.s.workflows.delete("b-taken");
      const renamedOnceFree = await prun(penv, "example");
      expect("and once the name is free the rename is made", published("example: taken") && !published("example: a thought") && renamedOnceFree.steps.includes("unpublished \"example: a thought\": no workflow file of its plugin gives that name now"));
      writeFileSync(exampleFile, asNamed);
      await prun(penv, "example");
      for (const [id, w] of [...f.s.workflows]) if (w.name === "example: taken") { f.s.workflows.delete(id); f.s.active.delete(id); f.s.paths.delete(id); f.s.published.delete(id); }
      // The plugin on throughout and its file's node ids all changed: its own workflow is still told, by the
      // plugin's credential it names.
      const asNumbered = readFileSync(exampleFile, "utf8");
      const ownNow = held("example: a thought")?.[0] as string;
      { const w = JSON.parse(asNumbered); w.nodes.forEach((node: any, at: number) => { node.id = `renumbered-${at}`; }); writeFileSync(exampleFile, JSON.stringify(w)); }
      const renumbered = await said(() => prun(penv, "example"));
      expect(`a file whose node ids all changed still replaces the plugin's own, told by its credential (${renumbered.slice(0, 120)})`, renumbered === "" && f.s.active.has(ownNow) && f.s.workflows.get(ownNow)?.nodes[0].id === "renumbered-0" && [...f.s.workflows].filter(([, w]) => w.name === "example: a thought").length === 1);
      writeFileSync(exampleFile, asNumbered);
      await prun(penv, "example");
      // Both signs come before being published: the plugin's own, unpublished by hand, is taken before a published
      // workflow of the name that only names the plugin's credential, which is then unpublished as a second.
      for (const map of [f.s.paths, f.s.published]) map.delete(ownNow);
      f.s.active.delete(ownNow);
      f.s.workflows.set("a-onlycred", { name: "example: a thought", nodes: [{ id: "operator-oc", name: "x", credentials: { httpHeaderAuth: { id: credId(runCredentialName("example")), name: "anything" } } }] }); f.s.active.add("a-onlycred");
      const signsFirst = await prun(penv, "example");
      expect("the workflow with both signs is taken before a published one with the credential alone", f.s.active.has(ownNow) && f.s.workflows.get(ownNow)?.nodes.length === 4 && !f.s.active.has("a-onlycred") && f.s.workflows.get("a-onlycred")?.nodes.length === 1 && signsFirst.steps.includes(`unpublished "example: a thought": it is a second workflow of that name that shows as a plugin's, and not the one this run loads the file into`));
      f.s.workflows.delete("a-onlycred");
      // The cases below change the plugin's own in n8n, and each puts it back as it was.
      const ownAsWas = JSON.stringify(f.s.workflows.get(ownNow));
      const ownBack = async (...planted: string[]) => {
        for (const id of planted) { f.s.workflows.delete(id); f.s.active.delete(id); f.s.paths.delete(id); f.s.published.delete(id); }
        const w = JSON.parse(ownAsWas);
        f.s.workflows.set(ownNow, w); f.s.active.add(ownNow); f.s.published.set(ownNow, JSON.parse(JSON.stringify(w.nodes)));
        const at = triggerPath(w); if (at !== undefined) f.s.paths.set(ownNow, at);
        await prun(penv, "example");
      };
      const stepsOf = async () => { let steps: string[] = ["not run"]; const failed = await said(async () => { steps = (await prun(penv, "example")).steps; }); return { failed, steps }; };
      const secondSaid = `unpublished "example: a thought": it is a second workflow of that name that shows as a plugin's, and not the one this run loads the file into`;
      // The own with its credentials gone: it carries the file's node ids in its saved nodes, and its published version other ids.
      const ownBare = () => {
        const bare = (id: (was: string, at: number) => string) => (JSON.parse(ownAsWas).nodes as any[]).map(({ credentials: _credentials, ...node }, at) => ({ ...node, id: id(node.id, at) }));
        f.s.workflows.set(ownNow, { ...JSON.parse(ownAsWas), nodes: bare((was) => was) }); f.s.published.set(ownNow, bare((_was, at) => `published-${at}`));
      };
      const onCredential = (id: string, credential: string | undefined) => { f.s.workflows.set(id, { name: "example: a thought", nodes: [{ id: `operator-${id}`, name: "x", credentials: { httpHeaderAuth: { id: credential, name: "anything" } } }] }); f.s.active.add(id); };
      // A node id is read from the saved nodes: that own, alone under the name, is replaced, and is no clash.
      ownBare();
      const bySavedIds = await stepsOf();
      expect(`the plugin's own is told by the node ids of its saved nodes (${bySavedIds.failed.slice(0, 160)})`, bySavedIds.failed === "" && f.s.active.has(ownNow) && [...f.s.workflows].filter(([, w]) => w.name === "example: a thought").length === 1 && bySavedIds.steps.includes("plugin workflows: 0 created, 1 replaced, 1 published, of example"));
      await ownBack();
      // A credential comes before a node id. That own, listed first, and a published workflow that names the
      // plugin's credential: the second is replaced, and the first, a plugin's by its node ids alone, is unpublished.
      ownBare(); onCredential("zz-onlycred", credId(runCredentialName("example")));
      const credFirst = await stepsOf();
      expect(`a workflow that names the plugin's credential is taken before one that only carries the file's node ids, which is unpublished as a second (${credFirst.failed.slice(0, 160)})`, credFirst.failed === "" && f.s.active.has("zz-onlycred") && f.s.workflows.get("zz-onlycred")?.nodes.length === 4 && !f.s.active.has(ownNow) && credFirst.steps.includes(secondSaid));
      await ownBack("zz-onlycred");
      // Of two alike and both published, the first n8n lists is replaced and the other unpublished: n8n lists by
      // its ids (measured), so every run takes the same one.
      f.s.workflows.set("a-copy", JSON.parse(ownAsWas)); f.s.active.add("a-copy"); f.s.published.set("a-copy", JSON.parse(ownAsWas).nodes);
      const firstOfAlike = await stepsOf();
      expect(`of two alike and both published the first n8n lists is replaced, and the other unpublished (${firstOfAlike.failed.slice(0, 160)})`, firstOfAlike.failed === "" && f.s.active.has("a-copy") && !f.s.active.has(ownNow) && firstOfAlike.steps.includes(secondSaid));
      await ownBack("a-copy");
      // A second of the name made around the credential of a plugin this run does not load shows as a plugin's too.
      f.s.creds.set("c-of-other", runCredentialName("other")); onCredential("zz-others", "c-of-other");
      const onAnothers = await stepsOf();
      expect(`a second workflow of the name on the credential of a plugin not loaded is unpublished (${onAnothers.failed.slice(0, 160)})`, onAnothers.failed === "" && !f.s.active.has("zz-others") && f.s.workflows.get("zz-others")?.nodes.length === 1 && f.s.active.has(ownNow) && onAnothers.steps.includes(secondSaid));
      f.s.creds.delete("c-of-other");
      await ownBack("zz-others");
      // The plugin's own, not published, beside a published second: a publish that fails is not said to leave it
      // published, since it was the second that was.
      for (const map of [f.s.paths, f.s.published]) map.delete(ownNow);
      f.s.active.delete(ownNow); onCredential("a-onlycred", credId(runCredentialName("example")));
      f.s.publishRefused = "example: a thought";
      const notServing = await said(() => prun(penv, "example"));
      f.s.publishRefused = "";
      expect(`a workflow not published before the run is not said to be still published, though a second of its name was (${notServing.slice(0, 300)})`, anyId(notServing) === notFinished(1, `"example: a thought": POST /api/v1/workflows/ID/publish → 500: n8n will not`, `: ${secondSaid}`));
      await ownBack("a-onlycred");
      // A name that only begins as a file's does is another name: an operator's workflow so named is no clash.
      const beginsFile = join(pdir, "example", "workflows", "begins.json");
      { const w = JSON.parse(PASSING_TEXT); w.name = "example: begins"; w.nodes[0].parameters.path = "example/begins"; writeFileSync(beginsFile, JSON.stringify(w)); }
      f.s.workflows.set("b-begins-alike", { name: "example: begins alike", nodes: [{ id: "operator-b1", name: "x" }] });
      const beginsAlike = await said(() => prun(penv, "example"));
      expect(`a workflow whose name only begins as the file's does is no clash (${beginsAlike.slice(0, 160)})`, beginsAlike === "" && published("example: begins") && f.s.workflows.get("b-begins-alike")?.nodes.length === 1);
      rmSync(beginsFile); f.s.workflows.delete("b-begins-alike");
      await prun(penv, "example");
      for (const [id, w] of [...f.s.workflows]) if (w.name === "example: begins") { f.s.workflows.delete(id); f.s.active.delete(id); f.s.paths.delete(id); f.s.published.delete(id); }
      // A file that gave the execution order and gives it no longer: n8n keeps it, and that is no setting beside the
      // file's, since the rules read it and ask for no value of it.
      { const w = JSON.parse(readFileSync(exampleFile, "utf8")); const { executionOrder: _order, ...rest } = w.settings; w.settings = rest; writeFileSync(exampleFile, JSON.stringify(w)); }
      const lessOrder = await said(() => prun(penv, "example"));
      expect(`a file that stops giving the execution order still loads and is published (${lessOrder.slice(0, 160)})`, lessOrder === "" && published("example: a thought") && (held("example: a thought")?.[1] as any).settings.executionOrder === "v1");
      { const w = JSON.parse(readFileSync(exampleFile, "utf8")); w.settings.executionOrder = "v1"; writeFileSync(exampleFile, JSON.stringify(w)); }
      await prun(penv, "example");
      // A setting n8n holds that the file does not give, as one set in n8n's editor: a write does not take it off, so
      // the workflow is not left published with it.
      (held("example: a thought")?.[1] as any).settings.errorWorkflow = "wf-of-an-operator";
      f.s.events.length = 0;
      const beside = await said(() => prun(penv, "example"));
      expect(`a workflow holding a setting its file does not give is unpublished, and the setting named (${beside.slice(0, 420)})`, beside === notFinished(1, `${notHeld("example: a thought", "errorWorkflow, which the file does not give")}; n8n keeps a setting a write leaves out: clear errorWorkflow in n8n where it lets you (one held as an empty value passes), or delete the workflow there, and run again`, tookOff("example: a thought")) && f.s.events.join() === "unpublish example: a thought");
      // Cleared as n8n's API clears it, to an empty string, it is no setting beside the file's.
      (held("example: a thought")?.[1] as any).settings.errorWorkflow = "";
      const clearedBeside = await said(() => prun(penv, "example"));
      expect(`a setting n8n holds as an empty string does not stop the publish (${clearedBeside.slice(0, 120)})`, clearedBeside === "" && published("example: a thought"));
      delete (held("example: a thought")?.[1] as any).settings.errorWorkflow;
      // So is one held as null; one held as false is a setting held.
      (held("example: a thought")?.[1] as any).settings.timezone = null;
      const nullBeside = await said(() => prun(penv, "example"));
      (held("example: a thought")?.[1] as any).settings.timezone = false;
      const falseBeside = await said(() => prun(penv, "example"));
      expect(`a setting held as null does not stop the publish, and one held as false does (${nullBeside.slice(0, 80)}; ${falseBeside.slice(0, 160)})`, nullBeside === "" && /\(timezone, which the file does not give\)/.test(falseBeside));
      // So is one held as 0 or as a blank, and so is a caller policy, which n8n kept as it kept an error workflow (measured).
      delete (held("example: a thought")?.[1] as any).settings.timezone;
      const heldBeside: string[] = [];
      for (const [setting, value] of [["timezone", 0], ["timezone", " "], ["callerPolicy", "any"]] as const) {
        (held("example: a thought")?.[1] as any).settings[setting] = value;
        heldBeside.push(await said(() => prun(penv, "example")));
        delete (held("example: a thought")?.[1] as any).settings[setting];
      }
      expect(`a setting held as 0 or as a blank, and a caller policy, each stop the publish (${heldBeside.map((told) => told.slice(60, 200)).join("; ")})`, heldBeside.length === 3 && heldBeside.slice(0, 2).every((told) => /\(timezone, which the file does not give\)/.test(told)) && /\(callerPolicy, which the file does not give\)/.test(heldBeside[2]));
      // A setting n8n lost and one it holds beside the file's are said in one refusal, the lost first.
      (held("example: a thought")?.[1] as any).settings.errorWorkflow = "wf-of-an-operator"; f.s.forgets = "saveExecutionProgress";
      const lostAndBeside = await said(() => prun(penv, "example"));
      f.s.forgets = "";
      expect(`a setting lost and one beside the file's are said together (${lostAndBeside.slice(60, 260)})`, lostAndBeside.includes("(saveExecutionProgress, errorWorkflow, which the file does not give)"));
      delete (held("example: a thought")?.[1] as any).settings.errorWorkflow;
      delete (held("example: a thought")?.[1] as any).settings.timezone;
      await prun(penv, "example");
      // A read n8n refuses once is asked again; refused twice, it is no read.
      f.s.readFailsTimes = 1;
      const readTwice = await said(() => prun(penv, "example"));
      f.s.readFailsTimes = 2;
      const unreadTwice = await said(() => prun(penv, "example"));
      f.s.readFailsTimes = 0;
      expect(`a read refused once is asked again, and one refused twice unpublishes (${readTwice.slice(0, 80)}; ${unreadTwice.slice(0, 120)})`, readTwice === "" && /what n8n holds of it could not be read back/.test(unreadTwice) && !published("example: a thought"));
      await prun(penv, "example");
      // A workflow n8n holds unpublished whose trigger's path changes is not unpublished ahead of its load.
      const aThought = held("example: a thought")?.[0] as string;
      const pathTo = (file: string, to: string) => { const w = JSON.parse(readFileSync(file, "utf8")); w.nodes[0].parameters.path = to; writeFileSync(file, JSON.stringify(w)); };
      const savedPath = (name: string, to: string) => { (held(name)?.[1] as any).nodes[0].parameters.path = to; };
      f.s.active.delete(aThought); f.s.paths.delete(aThought); f.s.published.delete(aThought);
      pathTo(exampleFile, "example/moved"); f.s.events.length = 0;
      await prun(penv, "example");
      expect(`a workflow not published whose path changes is only published (${f.s.events.join(", ")})`, f.s.events.join() === "publish example: a thought");
      // A credential n8n refuses leaves a workflow that was serving as it was, one whose path the run would move
      // among them: the credentials are made before anything is unpublished for a path.
      pathTo(exampleFile, "example/moved-2"); f.s.credentialRefuses = "*"; f.s.events.length = 0;
      const movedThenRefused = await said(() => prun(penv, "example"));
      f.s.credentialRefuses = "";
      expect(`a workflow whose path the run would move stays published where the credentials fail (${f.s.events.join(", ")}; ${movedThenRefused.slice(-200)})`, movedThenRefused === noCredentials(leftOut(`PATCH /api/v1/credentials/${credId(TRIGGER_CREDENTIAL_NAME)}`, "OB1 run trigger")) && f.s.events.length === 0 && published("example: a thought"));
      await prun(penv, "example");
      // And so the old self of a workflow its file renames: with the credentials refused the new one does not load,
      // and the old one stays published.
      const fileAsWas = readFileSync(exampleFile, "utf8");
      { const w = JSON.parse(fileAsWas); w.name = "example: renamed while refused"; writeFileSync(exampleFile, JSON.stringify(w)); }
      f.s.credentialRefuses = "*"; f.s.events.length = 0;
      const renamedThenRefused = await said(() => prun(penv, "example"));
      f.s.credentialRefuses = "";
      expect(`a renamed workflow's old self stays published where the credentials fail (${f.s.events.join(", ")}; ${renamedThenRefused.slice(0, 120)})`, renamedThenRefused.startsWith("the plugins' part of the run did not finish, 1 failure(s) — the plugins' credentials could not be made") && f.s.events.length === 0 && published("example: a thought"));
      writeFileSync(exampleFile, fileAsWas);
      await prun(penv, "example");
      // What is no longer any loaded plugin's is unpublished all the same: a plugin taken out, in a run whose
      // credentials n8n refuses.
      await prun(penv, "example,other");
      f.s.workflows.set("zz-trig", { name: "Mine on the trigger", nodes: [{ id: "operator-trig", name: "x", credentials: { httpHeaderAuth: { id: credId(TRIGGER_CREDENTIAL_NAME), name: "anything" } } }] }); f.s.active.add("zz-trig");
      f.s.credentialRefuses = "*"; f.s.events.length = 0;
      const offThenRefused = await said(() => prun(penv, "example"));
      f.s.credentialRefuses = "";
      expect(`a plugin taken out, and a workflow on the trigger key's credential, are unpublished though the loaded plugins' credentials fail (${f.s.events.join(", ")})`, f.s.events.join() === "unpublish other: one thought,unpublish Mine on the trigger" && offThenRefused.endsWith(': unpublished "other: one thought": its plugin is not in OB1_PLUGINS; unpublished "Mine on the trigger": it names the trigger key\'s credential, and is no workflow this run loads; no plugin\'s credential was deleted, as a workflow still published may name one: a run with no failure before that step deletes those no longer needed'));
      f.s.workflows.delete("zz-trig");
      await prun(penv, "example");
      // A clash leaves only the old self of the clashing file's workflow serving. What else the run no longer loads
      // is unpublished all the same: a plugin turned off, though its workflow carries node ids the clashing file has
      // too, and a workflow made by hand on the clashing plugin's own credential.
      await prun(penv, "example,other");
      const clashingFile = join(pdir, "example", "workflows", "clashing.json");
      { const w = JSON.parse(PASSING_TEXT); w.name = "example: clashing"; w.nodes[0].parameters.path = "example/clashing"; writeFileSync(clashingFile, JSON.stringify(w)); }
      f.s.workflows.set("b-clasher", { name: "example: clashing", nodes: [{ id: "operator-c1", name: "x" }] });
      f.s.workflows.set("zz-byhand", { name: "Mine by hand", nodes: [{ id: "operator-h1", name: "x", credentials: { httpHeaderAuth: { id: credId(runCredentialName("example")), name: "anything" } } }] }); f.s.active.add("zz-byhand");
      const sharesWithClashing = ((held("other: one thought")?.[1] as any).nodes as any[]).some((node) => (JSON.parse(PASSING_TEXT).nodes as any[]).some((of) => of.id === node.id));
      f.s.events.length = 0;
      const clashAndMore = await said(() => prun(penv, "example"));
      expect(`a clash keeps nothing else from being unloaded (${f.s.events.join(", ")}; ${clashAndMore.slice(-420, -180)})`, sharesWithClashing && /"example: clashing": n8n holds a workflow of that name, and it does not show as this plugin's own/.test(clashAndMore) && f.s.events.filter((event) => event.startsWith("unpublish ")).sort().join() === "unpublish Mine by hand,unpublish other: one thought" && published("example: a thought") && f.s.workflows.get("b-clasher")?.nodes.length === 1 && clashAndMore.includes('unpublished "other: one thought": its plugin is not in OB1_PLUGINS') && clashAndMore.includes('unpublished "Mine by hand": no workflow file of its plugin gives that name now'));
      rmSync(clashingFile);
      f.s.workflows.delete("b-clasher"); f.s.workflows.delete("zz-byhand");
      await prun(penv, "example");
      // An id held as an empty string is no node id of a file not loaded either: an operator's workflow under the
      // name such a file gives, each with a node of that id, is not told as the plugin's.
      const otherAsWas = readFileSync(otherFile, "utf8");
      { const w = JSON.parse(otherAsWas); for (const node of w.nodes) node.id = ""; writeFileSync(otherFile, JSON.stringify(w)); }
      f.s.workflows.set("zz-blank", { name: "other: one thought", nodes: [{ id: "", name: "x" }] }); f.s.active.add("zz-blank");
      await prun(penv, "example");
      expect("an id held as an empty string does not tell a workflow as a plugin's", f.s.active.has("zz-blank"));
      writeFileSync(otherFile, otherAsWas);
      f.s.workflows.delete("zz-blank"); f.s.active.delete("zz-blank");
      await prun(penv, "example");
      // One unpublished for its path's change whose settings n8n then does not hold is unpublished once, and said once.
      pathTo(exampleFile, "example/moved-3"); f.s.forgets = "saveExecutionProgress"; f.s.events.length = 0;
      const movedUnheld = await said(() => prun(penv, "example"));
      f.s.forgets = "";
      expect(`a workflow unpublished for its path's change is not unpublished again by the read-back (${f.s.events.join(", ")}; ${movedUnheld.slice(-330)})`, movedUnheld === notFinished(1, notHeld("example: a thought", "saveExecutionProgress"), ': unpublished "example: a thought": its trigger\'s path changes, and it was not published again') && f.s.events.join() === "unpublish example: a thought");
      await prun(penv, "example");
      // Two published workflows trade paths. Each is unpublished ahead of the loads, so neither's write or publish
      // finds its new path held. The paths are read from the published versions the listing gives, also where an edit
      // saved in n8n's editor already holds the new ones, and from the saved nodes where a listing gives no such version.
      const twoFile = join(pdir, "example", "workflows", "second.json");
      const pair = JSON.parse(PASSING_TEXT); pair.name = "example: second"; pair.nodes[0].parameters.path = "example/second-b";
      writeFileSync(twoFile, JSON.stringify(pair));
      await prun(penv, "example");
      const trading = async (lists: boolean, saved: boolean, mine: string, its: string) => {
        if (saved) { savedPath("example: a thought", mine); savedPath("example: second", its); }
        pathTo(exampleFile, mine); pathTo(twoFile, its);
        f.s.listsPublished = lists; f.s.events.length = 0;
        let steps: string[] = ["not run"];
        const failed = await said(async () => { steps = (await prun(penv, "example")).steps; });
        const again = await said(() => prun(penv, "example"));
        f.s.listsPublished = true;
        return `${failed}|${f.s.events.join()}|${steps.filter((l) => /^unpublished |^not run$|^plugin workflows/.test(l)).join()}|${again}`;
      };
      const tradedWell = "|unpublish example: a thought,unpublish example: second,publish example: a thought,publish example: second,publish example: a thought,publish example: second|plugin workflows: 0 created, 2 replaced, 2 published, of example|";
      const tradedPlain = await trading(true, false, "example/second-b", "example/moved-3");
      expect(`two workflows trading paths are each unpublished ahead of the loads, and a run after it unpublishes neither (${tradedPlain})`, tradedPlain === tradedWell);
      const editorSaved = await trading(true, true, "example/moved-3", "example/second-b");
      expect(`and so where their saved nodes already hold the new paths, by their published versions (${editorSaved})`, editorSaved === tradedWell);
      const bySaved = await trading(false, false, "example/second-b", "example/moved-3");
      expect(`and by the saved nodes where the listing gives no published version (${bySaved})`, bySaved === tradedWell);
      // n8n refuses every unpublish for one run, as the two trade paths again: each write is then refused for the
      // held path (409), its saved nodes changed all the same, and the run fails with where to look. The next run
      // reads the change from the published versions and settles it.
      pathTo(exampleFile, "example/moved-3"); pathTo(twoFile, "example/second-b");
      f.s.unpublishFails = true;
      const refusedAll = await said(() => prun(penv, "example"));
      f.s.unpublishFails = false; f.s.events.length = 0;
      const settledNext = await said(() => prun(penv, "example"));
      expect(`two workflows n8n would not unpublish, their writes refused for the held paths, are settled by the next run (${refusedAll.slice(0, 160)}; ${settledNext.slice(0, 120)}; ${f.s.events.join(", ")})`, /^the plugins' part of the run did not finish, 4 failure\(s\) — "example: a thought" could not be unpublished: /.test(refusedAll) && /"example: second": PUT \/api\/v1\/workflows\/[\w-]+ → 409: .* — n8n answers 409 where another workflow holds the trigger's path, example\/second-b, which the listing showed "example: a thought" on: one this run could not unpublish, or one it does not load, which is to be unpublished in n8n/.test(refusedAll) && !/unpublished "example: (a thought|second)"/.test(refusedAll) && settledNext === "" && f.s.events.join() === "unpublish example: a thought,unpublish example: second,publish example: a thought,publish example: second" && published("example: a thought") && published("example: second"));
      // A path held by a workflow this run does not load, and cannot tell as a plugin's: the publish is refused,
      // and the failure says where to look.
      f.s.workflows.set("stranger", { name: "Somebody's", nodes: [{ ...pair.nodes[0], id: "stranger-node", parameters: { ...pair.nodes[0].parameters, path: "example/held" } }] }); f.s.active.add("stranger"); f.s.paths.set("stranger", "example/held");
      pathTo(twoFile, "example/held"); f.s.events.length = 0;
      const heldElsewhere = await said(() => prun(penv, "example"));
      expect(`a path a stranger's workflow holds fails the workflow that wants it, with where to look (${heldElsewhere.slice(0, 400)}; ${f.s.events.join(", ")})`, /^the plugins' part of the run did not finish, 1 failure\(s\) — "example: second": POST \/api\/v1\/workflows\/[\w-]+\/publish → 409: .*conflict.* — n8n answers 409 where another workflow holds the trigger's path, example\/held, which the listing showed "Somebody's" on: one this run could not unpublish, or one it does not load, which is to be unpublished in n8n — the rest of the run was done: unpublished "example: second": its trigger's path changes, and it was not published again; no plugin's credential was deleted/.test(heldElsewhere) && f.s.events.join() === "unpublish example: second,publish example: a thought" && f.s.active.has("stranger"));
      // The failure names the published workflows the listing showed on the path, each name once: one whose saved
      // nodes have left the path while its published version holds it, and not one that only saves it.
      const onHeld = (id: string, name: string, live: boolean) => {
        f.s.workflows.set(id, { name, nodes: [{ ...pair.nodes[0], id: `${id}-node`, parameters: { ...pair.nodes[0].parameters, path: "example/held" } }] });
        if (live) { f.s.active.add(id); f.s.published.set(id, JSON.parse(JSON.stringify(f.s.workflows.get(id)?.nodes))); }
      };
      onHeld("stranger-2", "Another's", true); onHeld("stranger-3", "Another's", true); onHeld("stranger-4", "Somebody's draft", false);
      f.s.published.set("stranger", JSON.parse(JSON.stringify(f.s.workflows.get("stranger")?.nodes)));
      (f.s.workflows.get("stranger") as any).nodes[0].parameters.path = "example/left";
      const heldByMore = await said(() => prun(penv, "example"));
      expect(`the failure names each published workflow the listing showed on the path, once (${heldByMore.slice(0, 400)})`, heldByMore.includes(`holds the trigger's path, example/held, which the listing showed "Somebody's", "Another's" on: one this run`));
      for (const id of ["stranger-2", "stranger-3", "stranger-4"]) { f.s.workflows.delete(id); f.s.active.delete(id); f.s.published.delete(id); }
      (f.s.workflows.get("stranger") as any).nodes[0].parameters.path = "example/held"; f.s.published.delete("stranger");
      // A workflow whose saved path alone differs from its file's, its published version serving the file's path:
      // nothing is unpublished for it, since the write is judged by what is published.
      savedPath("example: a thought", "example/only-saved"); f.s.events.length = 0;
      await said(() => prun(penv, "example"));
      expect(`a workflow whose saved path alone differs from its file's is not unpublished ahead of its load (${f.s.events.join(", ")})`, f.s.events.join() === "publish example: a thought");
      for (const map of [f.s.workflows, f.s.paths]) map.delete("stranger");
      f.s.active.delete("stranger");
      await prun(penv, "example");
      expect("and the other loads once the stranger's is gone", published("example: second"));
      // A read n8n answers 409 is a read that failed, not a held path: only a write or a publish says that.
      f.s.readFails = true; f.s.readFailsStatus = 409;
      const read409 = await said(() => prun(penv, "example"));
      f.s.readFails = false; f.s.readFailsStatus = 503;
      expect(`a read answered 409 is said as a read, with no word of a held path (${read409.slice(0, 200)})`, /could not be read back \(GET \/api\/v1\/workflows\/[\w-]+ → 409: busy\)/.test(read409) && !/holds the trigger's path/.test(read409));
      rmSync(twoFile);
      await prun(penv, "example");
      // A workflow told by the trigger key's credential and by a file is said for its plugin, the file's.
      await prun(penv, "example,other");
      f.s.creds.delete(credId(runCredentialName("other")) as string);
      const byBoth = await prun(penv, "example");
      expect("a workflow that names the trigger key's credential and has a file's name and node id is said as its plugin's", byBoth.steps.includes("unpublished \"other: one thought\": its plugin is not in OB1_PLUGINS"));
      // A second workflow under a template's name, made by hand on a plugin's credential, is told by the credential.
      const plainTwo = join(pdir, "plain-two.json");
      writeFileSync(plainTwo, JSON.stringify({ name: "Plain two", nodes: [{ id: "p2", name: "x" }], connections: {}, settings: {} }));
      await prun(penv, "example,other", { workflows: [plainTwo] });
      f.s.workflows.set("zz-h9", { name: "Plain two", nodes: [{ id: "hand-9", name: "x", credentials: { httpHeaderAuth: { id: credId(runCredentialName("other")), name: "anything" } } }] }); f.s.active.add("zz-h9");
      f.s.deletedCreds.length = 0;
      const underTemplate = await prun(penv, "example", { workflows: [plainTwo] });
      expect(`a hand-made workflow under a template's name that names a plugin's credential is unpublished, and the credential deleted (${f.s.deletedCreds.join(",")})`, !f.s.active.has("zz-h9") && [...f.s.workflows].some(([id, w]) => w.name === "Plain two" && id !== "zz-h9" && f.s.active.has(id)) && f.s.deletedCreds.join() === "OB1 run — other" && underTemplate.steps.includes("unpublished \"Plain two\": its plugin is not in OB1_PLUGINS"));
      for (const [id, w] of [...f.s.workflows]) if (w.name === "Plain two") { f.s.workflows.delete(id); f.s.active.delete(id); f.s.published.delete(id); }
      rmSync(plainTwo);
      // A workflow whose saved nodes name no credential, its published version still naming its plugin's: told where
      // the listing gives that version.
      await prun(penv, "example,other");
      for (const node of (held("other: one thought")?.[1] as any).nodes) delete node.credentials;
      f.s.unpublished.length = 0;
      const byPublished = await prun({ ...base }, "", {}, (p) => p.filter((x) => x.plugin !== "other"));
      expect(`a workflow is told by a credential its published version names, where the listing gives it (${f.s.unpublished.sort().join(",")})`, f.s.unpublished.includes("other: one thought") && byPublished.steps.includes("unpublished \"other: one thought\": its plugin is no plugin of this checkout"));
      await prun(penv, "example");
      // And one whose saved nodes alone name a plugin's credential, its published version naming none, is left: it
      // sends no credential of the plugin's.
      await prun(penv, "example,other");
      f.s.workflows.set("zz-saved-only", { name: "An operator's, with a draft", nodes: [{ id: "operator-node-9", name: "x", credentials: { httpHeaderAuth: { id: credId(runCredentialName("other")), name: "anything" } } }] });
      f.s.active.add("zz-saved-only"); f.s.published.set("zz-saved-only", [{ id: "operator-node-9", name: "x" }]);
      await prun(penv, "example");
      expect("a workflow whose saved nodes alone name a plugin's credential stays published", f.s.active.has("zz-saved-only") && credId(runCredentialName("other")) === undefined);
      for (const map of [f.s.workflows, f.s.published]) map.delete("zz-saved-only");
      f.s.active.delete("zz-saved-only");
      // What the templates' part unloaded is in a failed run's account, in the words a run that ends well gives it,
      // less the pointer to lines the failure does not carry.
      const needs = join(pdir, "needs-vendor.json");
      writeFileSync(templateCreds, JSON.stringify([{ id: "ob1vendorOpt0001", name: "vendorish", optional: true, type: "linearApi", data: { apiKey: "${VENDOR_KEY}" } }]));
      writeFileSync(needs, JSON.stringify({ name: "Needs vendor", nodes: [{ id: "nv1", name: "x", credentials: { linearApi: { id: "ob1vendorOpt0001" } } }], connections: {}, settings: {} }));
      await prun(penv, "example", { credentials: [templateCreds], workflows: [needs] });
      f.s.publishRefused = "example: a thought";
      const withTemplates = await said(() => prun({ ...penv, VENDOR_KEY: "" }, "example", { credentials: [templateCreds], workflows: [needs] }));
      expect(`a failed run's account holds what the templates' part unloaded (${withTemplates.slice(0, 400)})`, anyId(withTemplates) === notFinished(1, `"example: a thought": POST /api/v1/workflows/ID/publish → 500: n8n will not${stillServing}`, ': unpublished "Needs vendor": its template was skipped this run; deleted credential "vendorish": its value is unset'));
      for (const [id, w] of [...f.s.workflows]) if (w.name === "Needs vendor") { f.s.workflows.delete(id); f.s.active.delete(id); f.s.published.delete(id); }
      rmSync(needs);
      // A file that carries another path's tag is told so once, in the run that gives it its own: a run that fails in
      // the plugins' part says it with its failures, and where the keys under the old tag cannot be read either, that
      // is said beside the failures and not in their place.
      for (const refusedAfter of [Infinity, 1]) {
        const carried = join(scratch, "check.carried.env");
        writeFileSync(carried, readFileSync(keyFile, "utf8"), { mode: 0o600 });
        f.s.logins = 0; f.s.loginFailsAfter = refusedAfter;
        const noted = await said(() => provision({ ...opts({ ...penv, ...parseEnv(readFileSync(carried, "utf8")) }, { plugins: pluginsIn(pdir, "example").map(inStep) }), envFile: carried }));
        f.s.loginFailsAfter = Infinity;
        rmSync(carried, { force: true });
        expect(`a run that fails in the plugins' part still says the tag its file carried${refusedAfter === 1 ? ", and that its keys could not be counted" : ""} (${noted.slice(-260)}; ${f.s.logins} sign-ins)`, noted.startsWith(`the plugins' part of the run did not finish, 1 failure(s) — "example: a thought": POST `) && (refusedAfter === 1
          ? /; and this file carried tag \S+, made for another path or machine, and now has its own; the keys under the old tag could not be counted \(.*429.*\)$/.test(noted)
          : /; and this file carried tag \S+, made for another path or machine, and now has its own; \d+ key\(s\) under the old tag still live — if this file was moved rather than copied, run again with --adopt to revoke them$/.test(noted)));
      }
      f.s.publishRefused = "";
      {
        const carried = join(scratch, "check.carried.env");
        writeFileSync(carried, readFileSync(keyFile, "utf8"), { mode: 0o600 });
        f.s.logins = 0; f.s.loginFailsAfter = 1;
        const alone = await said(() => provision({ ...opts({ ...penv, ...parseEnv(readFileSync(carried, "utf8")) }, { plugins: pluginsIn(pdir, "example").map(inStep) }), envFile: carried }));
        f.s.loginFailsAfter = Infinity;
        rmSync(carried, { force: true });
        expect(`where nothing of the plugins' part failed, a failure to read the old tag's keys is the run's own (${alone.slice(0, 160)})`, alone !== "" && !alone.startsWith("the plugins' part") && /429/.test(alone));
      }
      await prun(penv, "example");
      // An enabled plugin whose workflow file has left the checkout: its workflow goes all the same, told by its credential.
      f.s.unpublished.length = 0; f.s.deletedCreds.length = 0;
      const fileGone = await prun(penv, "example", {}, (p) => p.map((x) => (x.plugin === "example" ? { ...x, files: [], declared: declaredWorkflows(null) } : x)));
      expect(`an enabled plugin whose workflow file is gone has its workflow unpublished and its credentials deleted (${f.s.unpublished.join(",")}; ${f.s.deletedCreds.sort().join(",")})`, f.s.unpublished.join() === "example: a thought" && f.s.deletedCreds.sort().join() === "OB1 run trigger,OB1 run — example" && fileGone.steps.includes("unpublished \"example: a thought\": its plugin has no workflow file now") && fileGone.steps.includes("deleted credential \"OB1 run — example\": its plugin has no workflow file now") && fileGone.steps.includes("deleted credential \"OB1 run trigger\": no plugin's workflow is loaded"));
      // Every plugin off, with no key in the env. One workflow names no credential n8n still holds, both of its having
      // been deleted by hand: it is told by its file, the name with a node id. The other's plugin's directory is gone:
      // it is told by its credential.
      writeFileSync(exampleFile, PASSING_TEXT);
      await prun(penv, "example,other");
      f.s.creds.delete(credId(runCredentialName("example")) as string);
      f.s.creds.delete(credId(TRIGGER_CREDENTIAL_NAME) as string);
      f.s.unpublished.length = 0; f.s.deletedCreds.length = 0;
      const none = await prun({ ...base }, "", {}, (p) => p.filter((x) => x.plugin !== "other"));
      expect(`with no plugin enabled and no key asked for, a workflow is unpublished by its file or by its credential, and the credential left goes (${f.s.unpublished.sort().join(",")}; ${f.s.deletedCreds.sort().join(",")})`, f.s.unpublished.sort().join() === "example: one thought,other: one thought" && f.s.deletedCreds.join() === "OB1 run — other" && none.steps.includes("unpublished \"example: one thought\": its plugin is not in OB1_PLUGINS") && none.steps.includes("unpublished \"other: one thought\": its plugin is no plugin of this checkout") && none.steps.includes("deleted credential \"OB1 run — other\": its plugin is no plugin of this checkout"));
      // A plugin's first load after every plugin was off, with no plugin credential left in n8n and no other plugin's
      // file: its own earlier workflow, told by the file's node ids, is replaced, and no second is made.
      const over = await prun({ ...penv, OB1_RUN_KEYS: `example=${keyX}` }, "example", {}, (p) => p.filter((x) => x.plugin === "example"));
      expect(`a load with no plugin credential in n8n replaces the plugin's own earlier workflow (${[...f.s.workflows].filter(([, w]) => w.name === "example: one thought").length})`, [...f.s.workflows].filter(([, w]) => w.name === "example: one thought").length === 1 && over.steps.includes("plugin workflows: 0 created, 1 replaced, 1 published, of example"));
      await prun({ ...base }, "");
      // What the unloading leaves: a template this run loads under a name a file of a plugin that is off gives, and an
      // operator's own workflow that has such a name and none of the file's nodes.
      const namesake = join(pdir, "namesake.json");
      writeFileSync(namesake, JSON.stringify({ name: "other: one thought", nodes: [{ id: "5b0e5502-0001-4e4c-8f20-000000000001", name: "x" }], connections: {}, settings: {} }));
      f.s.workflows.set("own", { name: "example: one thought", nodes: [{ id: "operator-own", name: "x" }] }); f.s.active.add("own");
      f.s.unpublished.length = 0;
      await prun({ ...base }, "", { workflows: [namesake] });
      expect(`a template loaded under a plugin file's name, and an operator's workflow that only shares one, are not unloaded (${f.s.unpublished.join(",")})`, f.s.unpublished.length === 0 && f.s.active.has("own") && [...f.s.workflows].some(([id, w]) => w.name === "other: one thought" && w.nodes.length === 1 && f.s.active.has(id)));
      rmSync(namesake);
      f.s.workflows.delete("own"); f.s.active.delete("own");
      // Either thing a workflow is told by is reason enough to ask n8n for its workflows: a file alone, with no credential of a
      // plugin's left in n8n, and a credential alone, with no workflow file in the checkout.
      reset();
      await prun(penv, "example");
      f.s.creds.clear(); f.s.unpublished.length = 0;
      await prun({ ...base }, "");
      expect(`a workflow is told by its file where n8n holds no credential of a plugin's at all (${f.s.unpublished.join(",")})`, f.s.unpublished.join() === "example: one thought");
      reset();
      f.s.creds.set("gone-run", "OB1 run — gone");
      f.s.workflows.set("orphan", { name: "Left behind", nodes: [{ id: "o1", name: "x", credentials: { httpHeaderAuth: { id: "gone-run" } } }] }); f.s.active.add("orphan");
      await provision(opts({ ...base, ...file() }, { plugins: [{ plugin: "bare", enabled: true, files: [], declared: declaredWorkflows(null) }] }));
      expect(`a workflow is told by a credential where the checkout holds no workflow file (${f.s.unpublished.join(",")}; ${f.s.deletedCreds.join(",")})`, f.s.unpublished.join() === "Left behind" && f.s.deletedCreds.join() === "OB1 run — gone");
      reset();
      writeFileSync(exampleFile, PASSING_TEXT);

      // The rules' own planted cases, each as an enabled plugin's one file: provisioning refuses what the module refuses,
      // in the module's words, and takes the rest. The facts are provisioning's own: a declaration that says nothing, and
      // the planted outside credential pinned in n8n to its host. A case that changes a fact is the checker's to run.
      const sweepPlugins: PluginFiles[] = [{ plugin: "example", enabled: true, files: [exampleFile], declared: declaredWorkflows('{ "one-thought": {} }'), credentials: vendor(pinnedTo(PLANTED_FACTS.credentials[0].host)) }];
      const sweepFacts: WorkflowFacts = { ...factsOf("example", "one-thought", {}, DEFAULT_DEADLINE_S), credentials: PLANTED_FACTS.credentials };
      let swept = 0, sweptRefused = 0;
      for (const p of PLANTED) {
        if (p.facts !== undefined) continue;
        const kept = keepsEveryRule();
        const made = p.plant?.(kept);
        const text = JSON.stringify(made === undefined ? kept : made) ?? "";
        writeFileSync(exampleFile, text);
        const want = workflowFileProblems(text, sweepFacts).map(problemText);
        const got = await said(async () => planPluginWorkflows(sweepPlugins, { ...penv, OB1_RUN_KEYS: `example=${keyX}` }));
        if (want.length === 0 ? got !== "" : !want.every((t) => got.includes(`plugins/example/workflows/one-thought.json: ${t}`))) fails.push(`planted case "${p.name}": provisioning ${got ? "refuses it otherwise than the rules do" : "takes it, and the rules refuse it"} (${got.slice(0, 200)})`);
        swept++;
        if (want.length) sweptRefused++;
      }
      writeFileSync(exampleFile, PASSING_TEXT);
      expect(`the rules' planted cases were put to provisioning (${swept} of ${PLANTED.length}, ${sweptRefused} refused)`, swept >= 200 && sweptRefused >= 150 && workflowProblems(keepsEveryRule(), sweepFacts).length === 0);
    } finally {
      rmSync(pdir, { recursive: true, force: true });
      rmSync(inStepDir, { recursive: true, force: true });
      rmSync(templateCreds, { force: true });
    }

    f.s.loginStatus = 429;
    expect("a rate-limited sign-in says so, not 'wrong password'", await rejects(() => ensureApiKey(opts({ ...base }, { rotate: true })), /rate-limits sign-in/));
    f.s.loginStatus = 200;
    f.s.email = "ops@example.org";
    expect("the owner's email comes from N8N_OWNER_EMAIL", (await ensureApiKey(opts({ ...base, N8N_OWNER_EMAIL: "ops@example.org" }, { rotate: true }))).minted);
    expect("without it, the default email is tried and refused, and the message says so", await rejects(() => ensureApiKey(opts({ ...base }, { rotate: true })), /sign-in as operator@ob1\.local failed \(401\)/));
    f.s.email = DEFAULT_OWNER_EMAIL;
    const otherHash = await Bun.password.hash("other", { algorithm: "bcrypt", cost: 4 });
    expect("a hash out of step with the password is refused before any sign-in", await rejects(() => ensureApiKey(opts({ ...base, N8N_OWNER_PASSWORD_HASH: otherHash }, { rotate: true })), /does not match N8N_OWNER_PASSWORD/));
    expect("a password over 72 bytes is refused", await rejects(() => ensureApiKey(opts({ N8N_OWNER_PASSWORD: "Ob1-" + "x".repeat(70) }, { rotate: true })), /over 72 bytes/));
    writeFileSync(keyFile, `N8N_OWNER_PASSWORD_HASH=${otherHash}\n`, { mode: 0o600 });
    expect("an unquoted hash line is refused before anything is written", await rejects(() => provision(opts({ ...base, N8N_OWNER_PASSWORD_HASH: otherHash })), /not single-quoted/));

    // A user and password in --url (a front before n8n) go as Basic on every
    // request, on every Bun, beside n8n's own key or session, and no URL
    // fetched carries them (SMD-2894). A mint, then a reuse: the readiness
    // wait, the sign-in, the internal and public calls, both key probes.
    const fronted = f.base.replace("://", "://op:p%40ss@");
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
      fetched.push(input instanceof Request ? input.url : String(input));
      return realFetch(input, init);
    }, realFetch);
    writeFileSync(keyFile, "", { mode: 0o600 });
    f.s.authorizations.length = 0;
    try {
      await waitReady(fronted, 5_000);
      await provision(opts({ ...base }, { base: fronted }));
      await provision(opts({ ...base, ...file() }, { base: fronted }));
    } finally {
      globalThis.fetch = realFetch;
    }
    const basic = `Basic ${Buffer.from("op:p@ss").toString("base64")}`;
    expect("--url's user and password go as Basic on every request", f.s.authorizations.length >= 6 && f.s.authorizations.every((a) => a === basic));
    expect("no URL fetched carries --url's user and password", fetched.length === f.s.authorizations.length && fetched.every((x) => x.startsWith(f.base)));
    expect("a failed readiness wait names n8n's URL with its password masked", await rejects(() => waitReady("http://op:secret@127.0.0.1:9", 0), /^n8n at http:\/\/\*\*\*@127\.0\.0\.1:9 was not ready/));
  } finally {
    f.stop();
    rmSync(keyFile, { force: true });
  }

  for (const x of fails) console.error(`FAIL ${x}`);
  console.log(fails.length ? `provision self-check: ${fails.length} failed` : "provision self-check: OK");
  return fails.length ? 1 : 0;
}

/**
 * The self-check, its env files in a directory of their own, not this one in the checkout: a run killed midway
 * leaves nothing in the tree, and a read-only checkout runs it. The directory goes on return or throw; a kill
 * leaves it in the temp directory (SMD-3639).
 */
async function selfCheck(): Promise<number> {
  const scratch = mkdtempSync(join(tmpdir(), "ob1-provision-check-"));
  try {
    return await selfCheckIn(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main && process.argv.includes("--self-check")) process.exit(await selfCheck());

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
  const usage = "usage: bun deploy/orchestration/provision.ts [--init] [--env-file deploy/.env] [--rotate] [--adopt] [--url http://127.0.0.1:5678]";
  const unknown = args.filter((a, i) => a.startsWith("--") && !["--env-file", "--rotate", "--url", "--init", "--adopt"].includes(a) && !["--env-file", "--url"].includes(args[i - 1]));
  if (unknown.length) {
    console.error(`unknown flag ${unknown[0]}\n${usage}`);
    process.exit(2);
  }
  const envFile = resolve(flag("env-file") ?? join(HERE, "..", ".env"));
  if (!existsSync(envFile)) {
    console.error(`${envFile} does not exist — the profile's keys live in the stack's env file (deploy/.env; --env-file names another)`);
    process.exit(2);
  }
  if (args.includes("--init")) {
    const written = await initSecrets(envFile);
    console.log(written.length ? `wrote ${written.join(", ")} to ${envFile}` : `${envFile} already holds the profile's secrets`);
    const env = parseEnv(readFileSync(envFile, "utf8"));
    if (!env.N8N_BRAIN_CAPTURE_KEY) console.log("optional: N8N_BRAIN_CAPTURE_KEY, for a template that captures into the brain through the REST core at http://api:8000 (none ships yet) — cd server-portable && bun keygen.ts --name n8n --scope capture; the key into N8N_BRAIN_CAPTURE_KEY, the line it prints into MCP_ACCESS_KEYS, then recreate the REST core, which reads the list (compose up -d api; a restart keeps the old keys), and provision again");
    console.log("back up N8N_ENCRYPTION_KEY and N8N_OWNER_PASSWORD with POSTGRES_PASSWORD; if n8n was running, recreate it (compose --profile orchestration up -d n8n; not `compose restart`, which keeps the old values)");
    process.exit(0);
  }
  const env = parseEnv(readFileSync(envFile, "utf8"));
  const base = flag("url") ?? `http://127.0.0.1:${env.N8N_PORT || "5678"}`;
  try {
    await waitReady(base);
    const { steps } = await provision({ base, env, envFile, credentials: [PROFILE_CREDENTIALS], workflows: templatesIn(PROFILE_TEMPLATES), pipelines: loadPipelines(PIPELINES_FILE), plugins: cliPlugins(env), rotate: args.includes("--rotate"), adopt: args.includes("--adopt") });
    console.log(`n8n at ${shownUrl(base)} provisioned:\n  ${steps.join("\n  ")}`);
  } catch (e) {
    console.error(`provision failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

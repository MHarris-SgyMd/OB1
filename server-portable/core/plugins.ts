// The plugin host (SMD-2310): which plugins this brain runs, and each
// operation as both servers serve it. The operator names them in OB1_PLUGINS;
// every plugin in the tree is imported by name (../plugins/registry.ts — no
// import() by a name the environment gives), its manifest checked whether or
// not it is enabled, and only an enabled plugin's operations reach the REST
// core's routes, the MCP server's tools/list, the OpenAPI document and whoami.
// A plugin reaches the brain's thoughts through ctx.call alone: a core
// operation its operation or hook declares, within the bound of the caller's
// scope and the declaration's (core/bound.ts, SMD-5498), with its own schema.

import { z } from "zod";
import { PLUGIN_NAME_RE } from "../../db/plugin-logins.mjs";
import { PLUGINS } from "../../plugins/registry.ts";
import type { Principal } from "../auth.ts";
import { scopeOf, TOOL_NAMES, unlocks, type ToolName } from "../tools.ts";
import { boundAllows, boundOf, type Declaration } from "./bound.ts";
import type { GuiPage, HookAnswer, HookRequest, Method, HandlerOperation, OperationContract, PluginContext, PluginHook, PluginManifest, PluginOutcome, PluginScope, Shape, Trust } from "../plugin-sdk.ts";
import { CALLS, pathFields, type CallOptions } from "./calls.ts";
import { failure } from "./refusal.ts";
import { isRecord } from "../is-record.ts";
import { withSpan } from "../spans.ts";
import { asBackground } from "../model-call.ts";
import { SPECS } from "./schemas.ts";
import { declarationProblems, DEFAULT_DEADLINE_S, triggerPathOf } from "../plugin-workflows.ts";
import type { createCore } from "./index.ts";

type Core = ReturnType<typeof createCore>;

/** A plugin's name: lower-case words joined by single hyphens, at most 32 characters. */
const PLUGIN_NAME = PLUGIN_NAME_RE;
/** An operation's key: lower-case words joined by single underscores. */
const OPERATION_KEY = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
/** A field name a query string carries as written (rest-client sends no other). */
const QUERY_NAME = /^[A-Za-z0-9_.-]+$/;
/** The types the REST core reads back from a query string's text (rest/app.ts inputFromQueryShape). */
const QUERY_SCALARS = new Set(["string", "number", "integer", "boolean"]);
/** A field's parse of one value at load, never a throw: a step that throws on it (or awaits) is a value it refuses here. */
function parses(field: z.ZodType, value: unknown): { ok: true; data: unknown } | { ok: false } {
  try {
    const r = field.safeParse(value);
    return r.success ? { ok: true, data: r.data } : { ok: false };
  } catch {
    return { ok: false };
  }
}
/**
 * A step in a URL field's schema that takes a value of any type — a
 * preprocess (a pipe from a transform), a coerce, a catch — or none. The MCP
 * server sends the value its client sent, which a URL carries as text and the
 * REST core reads back by the field's own type, so such a step would see
 * another value than index.ts's does (review pass 3: a coerce.boolean's
 * "false" arrived as false where index.ts parsed true). Walked, not sampled
 * (review pass 4: a preprocess keyed on "1.50" or on 1 passed every probe). A
 * codec's input side is the field's own type, so a stringbool is fine.
 */
function anyTypeStep(schema: unknown, seen = new Set<unknown>()): string | null {
  const def = (schema as { _zod?: { def?: Record<string, unknown> } } | null)?._zod?.def;
  if (!def || seen.has(def)) return null;
  seen.add(def);
  if (def.coerce === true) return "a coerce";
  if (def.type === "catch") return "a catch";
  if (def.type === "pipe" && (def.in as { _zod?: { def?: { type?: string } } } | undefined)?._zod?.def?.type === "transform") return "a preprocess";
  for (const key of ["innerType", "in", "out", "element"]) {
    const found = anyTypeStep(def[key], seen);
    if (found) return found;
  }
  for (const key of ["options", "items"]) {
    for (const sub of Array.isArray(def[key]) ? (def[key] as unknown[]) : []) {
      const found = anyTypeStep(sub, seen);
      if (found) return found;
    }
  }
  return null;
}
/** An operation's path under its plugin's: `/` and segments, each lower-case words and hyphens or one `{field}`. */
const OPERATION_PATH = /^(?:\/(?:[a-z0-9]+(?:-[a-z0-9]+)*|\{[a-z_]+\}))+$/;
/** A webhook's name: one path segment of lower-case words and hyphens. */
const HOOK_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The statuses a webhook may answer its sender with. */
const HOOK_STATUSES = new Set([200, 202, 204, 400, 401, 403, 404, 409, 413, 422, 503]);
/** A GUI page's path under the plugin's: `/` and segments of lower-case words and hyphens. */
const GUI_PATH = /^(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
/** A refusal's code: upper-case words joined by underscores, as the core's are. */
const REFUSAL_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
const SCOPES: readonly PluginScope[] = ["read", "capture", "write"];
const METHODS: readonly Method[] = ["GET", "POST", "PATCH", "DELETE"];
const REFUSAL_STATUSES = new Set([400, 403, 404, 409, 422, 503]);

/** An enabled plugin's operation, as both servers serve it. */
export type LoadedOp = {
  plugin: string;
  /** The operation's key in its manifest. */
  key: string;
  /** Its MCP tool name and OpenAPI operationId: `<plugin>_<key>`, the plugin's hyphens read as `_`. */
  tool: string;
  scope: PluginScope;
  method: Method;
  /** Its REST path: `/v1/plugins/<plugin>` and the operation's own. */
  path: string;
  title: string;
  description: string;
  annotations: NonNullable<OperationContract["annotations"]>;
  /** The core operations its handler may call (SMD-5498): its manifest's `calls`, none when it lists none. */
  calls: readonly ToolName[];
  /** The input's shape, for reading a query string's fields by type. */
  shape: Shape;
  input: z.ZodObject<Shape>;
  output: z.ZodObject<Shape>;
} & ({ handler: HandlerOperation["handler"]; workflow?: undefined } | { workflow: LoadedWorkflow; handler?: undefined });

/** The workflow that implements an operation, as its manifest declares it, the defaults filled in. */
export type LoadedWorkflow = {
  name: string;
  /** Its trigger's path in n8n, which check 31 and provisioning hold its file to. */
  path: string;
  deadlineSeconds: number;
  idempotent: boolean;
};

export type LoadedPlugin = { name: string; title: string; description: string; operations: LoadedOp[]; pages: GuiPage[]; hooks: LoadedHook[] };

/** An enabled plugin's webhook, as the REST core serves it. */
export type LoadedHook = { plugin: string; name: string; path: string; description: string; calls: readonly ToolName[]; handler: PluginHook["handler"] };

/** An operation's tool name: `<plugin>_<key>`, the plugin's hyphens read as `_` so the name is one word to a client. */
export const toolNameOf = (plugin: string, key: string): string => `${plugin.replace(/-/g, "_")}_${key}`;

/** The plugin names OB1_PLUGINS lists: comma-separated, each trimmed, blanks dropped. */
export function pluginNames(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((n) => n.trim()).filter(Boolean);
}

/** A field's JSON-schema type on one side of the parse, or null when it has none or cannot be stated. */
function jsonSchemaType(field: z.ZodType, io: "input" | "output"): string | null {
  try {
    return ((z.toJSONSchema(field, { io }) as { type?: unknown }).type as string) ?? null;
  } catch {
    return null;
  }
}

/**
 * What is wrong with an operation's or a hook's `calls` (SMD-5498): a list of
 * core operations, each named once, each one its own scope reaches. A hook's
 * scope is capture. A call its scope could never make is a declaration that
 * promises what ctx.call would refuse, so it is refused here, at the load.
 */
function callProblems(where: string, scope: PluginScope, calls: unknown): string[] {
  if (calls === undefined) return [];
  if (!Array.isArray(calls)) return [`${where}: calls is a list of core operations`];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const name of calls) {
    if (typeof name !== "string" || !(TOOL_NAMES as readonly string[]).includes(name)) { problems.push(`${where}: calls names ${JSON.stringify(name)}, which is no core operation`); continue; }
    if (seen.has(name)) problems.push(`${where}: calls names ${name} twice`);
    seen.add(name);
    const needs = scopeOf(name as ToolName);
    if (!unlocks({ scope }, needs)) problems.push(`${where}: calls ${name}, which needs ${needs} scope, past its own ${scope} scope`);
  }
  return problems;
}

/**
 * What is wrong with a set of manifests, one sentence each — every manifest in
 * the tree, enabled or not, so a broken plugin fails the suites rather than
 * the brain that first turns it on. Pure.
 */
export function manifestProblems(manifests: readonly PluginManifest[]): string[] {
  const problems: string[] = [];
  const plugins = new Set<string>();
  // A tool name a plugin takes, and who took it first: the core's twenty, then each plugin's.
  const tools = new Map<string, string>(TOOL_NAMES.map((t) => [t, "the core"]));
  for (const m of manifests) {
    const at = `plugin ${JSON.stringify(m.name)}`;
    if (!PLUGIN_NAME.test(m.name) || m.name.length > 32) problems.push(`${at}: a name is lower-case words joined by single hyphens, at most 32 characters`);
    if (plugins.has(m.name)) problems.push(`${at}: two plugins share the name`);
    plugins.add(m.name);
    if (!m.title?.trim() || !m.description?.trim()) problems.push(`${at}: a title and a description are required`);
    const keys = Object.keys(m.operations ?? {});
    if (keys.length === 0) problems.push(`${at}: no operations`);
    // Its workflows (SMD-5503): each declared soundly, and named by one operation.
    problems.push(...declarationProblems(m.workflows).map((p) => `${at} ${p}`));
    const declared: Record<string, unknown> = isRecord(m.workflows) ? m.workflows : {};
    const implementing = new Map<string, string>();
    // Each route taken so far, as its method and segments: two that one request could match are refused, not ordered.
    const routes: { key: string; method: string; segments: string[] }[] = [];
    for (const key of keys) {
      const op = m.operations[key];
      const where = `${at} operation ${JSON.stringify(key)}`;
      if (!OPERATION_KEY.test(key)) problems.push(`${where}: a key is lower-case words joined by single underscores`);
      const tool = toolNameOf(m.name, key);
      const holder = tools.get(tool);
      if (holder) problems.push(`${where}: its tool name ${tool} is ${holder}'s`);
      // The Claude API's tool names are at most 64 characters (^[a-zA-Z0-9_-]{1,64}$).
      if (tool.length > 64) problems.push(`${where}: its tool name ${tool} is over 64 characters`);
      else tools.set(tool, at);
      if (!SCOPES.includes(op.scope)) problems.push(`${where}: scope ${JSON.stringify(op.scope)} is not read, capture or write`);
      if (!METHODS.includes(op.method)) problems.push(`${where}: method ${JSON.stringify(op.method)} is not GET, POST, PATCH or DELETE`);
      if (!OPERATION_PATH.test(op.path ?? "")) problems.push(`${where}: path ${JSON.stringify(op.path)} is not segments of lower-case words and hyphens, or {field}`);
      // A {field} matches any segment, so `/items/{id}` and `/items/latest`
      // both match /items/latest: refused, rather than one hiding the other.
      const segments = (op.path ?? "").split("/").slice(1);
      const clash = routes.find((r) => r.method === op.method && r.segments.length === segments.length && r.segments.every((s, i) => s === segments[i] || s.startsWith("{") || segments[i].startsWith("{")));
      if (clash) problems.push(`${where}: its route ${op.method} ${op.path} matches a request operation ${JSON.stringify(clash.key)}'s does`);
      routes.push({ key, method: op.method, segments });
      if (!op.title?.trim() || !op.description?.trim()) problems.push(`${where}: a title and a description are required`);
      const fields = pathFields(op.path ?? "");
      for (const [i, f] of fields.entries()) {
        const field = (op.input ?? {})[f];
        if (fields.indexOf(f) !== i) problems.push(`${where}: its path names {${f}} twice`);
        else if (!field) problems.push(`${where}: its path's {${f}} is no input field`);
        // A path segment is text: a field of another type could never be reached over REST.
        else if (jsonSchemaType(field, "input") !== "string") problems.push(`${where}: its path's {${f}} is not a string field`);
        // A path segment is always there: a field that may be absent is one MCP could call without.
        else if (parses(field, undefined).ok) problems.push(`${where}: its path's {${f}} is optional or defaulted, and a path field is always given`);
        else {
          const step = anyTypeStep(field);
          if (step) problems.push(`${where}: its path's {${f}} has ${step}, which takes a value of any type, where a path carries text`);
        }
      }
      // A GET's or a DELETE's input rides the query string, through the REST
      // core and through the MCP server that calls it: each field one the REST
      // core reads back as it was sent — text, a number, a boolean, or a list of
      // text whose absence is the empty list, as a query carries no empty list
      // and no null (SMD-2287 PR 4a review pass 1: a nullable number arrived as
      // text, a list of numbers as strings, an empty list as none).
      if (op.method === "GET" || op.method === "DELETE") {
        for (const [f, field] of Object.entries(op.input ?? {})) {
          if (fields.includes(f)) continue;
          if (!QUERY_NAME.test(f)) { problems.push(`${where}: its input field ${JSON.stringify(f)} is no name a query string carries`); continue; }
          let js: { type?: string; items?: { type?: string } } = {};
          try { js = z.toJSONSchema(field, { io: "input" }) as typeof js; } catch { /* a schema JSON cannot state: refused below as no type */ }
          if (js.type === "array") {
            // Absent and [] the same value: a query string sends no empty list, so [] arrives as absent (review pass 4: a transform past the default gave them apart).
            const absent = parses(field, undefined);
            const empty = parses(field, []);
            if (js.items?.type !== "string") problems.push(`${where}: its query field ${f} is a list of other than text, which a query string carries as text`);
            else if (!(absent.ok && Array.isArray(absent.data) && absent.data.length === 0 && (!empty.ok || JSON.stringify(empty.data) === "[]"))) problems.push(`${where}: its query field ${f} is a list whose absence is not [] as [] is: a query string carries no empty list`);
          } else if (!QUERY_SCALARS.has(js.type ?? "")) {
            problems.push(`${where}: its query field ${f} is not text, a number or a boolean (nullable, a union or an object), which a query string cannot carry as it was given`);
            continue;
          }
          const step = anyTypeStep(field);
          if (step) problems.push(`${where}: its query field ${f} has ${step}, which takes a value of any type, where a query string carries text`);
        }
      }
      // tools/list states the input as JSON Schema: a type it cannot state (a
      // date, a bigint, a map) is a tool no client could be shown. A transform
      // is fine — the MCP server as a REST client sends the input its client
      // sent, which the REST core parses once (SMD-2287 PR 4a review pass 2).
      try {
        z.toJSONSchema(z.object(op.input ?? {}), { io: "input" });
      } catch {
        problems.push(`${where}: its input schema cannot be stated as JSON Schema, which tools/list shows`);
      }
      // The output is held to its schema once, here, and the MCP SDK holds the
      // held value to it again: a transform would answer REST and fail MCP.
      try {
        z.toJSONSchema(z.object(op.output ?? {}), { io: "output" });
      } catch {
        problems.push(`${where}: its output schema transforms or cannot be stated as JSON Schema`);
      }
      if (op.workflow === undefined) {
        if (typeof op.handler !== "function") problems.push(`${where}: no handler`);
      } else {
        if (op.handler !== undefined) problems.push(`${where}: both a handler and a workflow: an operation has one implementation`);
        const first = implementing.get(op.workflow);
        if (!Object.hasOwn(declared, op.workflow)) problems.push(`${where}: names workflow ${JSON.stringify(op.workflow)}, which its manifest's workflows does not declare`);
        else if (first !== undefined) problems.push(`${where}: names workflow ${JSON.stringify(op.workflow)}, which operation ${JSON.stringify(first)} names already: a workflow implements one operation`);
        else implementing.set(op.workflow, key);
        // One word on it, the declaration's: the lint and the retry rule read that one, and a client reads the hint.
        if (op.annotations?.idempotentHint !== undefined) problems.push(`${where}: states idempotentHint, which a workflow operation takes from its workflow's idempotent`);
      }
      if (SCOPES.includes(op.scope)) problems.push(...callProblems(where, op.scope, op.calls));
    }
    for (const name of Object.keys(declared)) if (!implementing.has(name)) problems.push(`${at} workflow ${JSON.stringify(name)}: no operation names it`);
    // Its webhooks: a name that is one path segment, a description, a handler.
    for (const [name, hook] of Object.entries(m.hooks ?? {})) {
      const where = `${at} hook ${JSON.stringify(name)}`;
      if (!HOOK_NAME.test(name)) problems.push(`${where}: a hook's name is lower-case words joined by single hyphens`);
      if (!hook || typeof hook !== "object") { problems.push(`${where}: a hook is { description, handler }`); continue; }
      if (!hook.description?.trim()) problems.push(`${where}: a description is required`);
      if (typeof hook.handler !== "function") problems.push(`${where}: no handler`);
      problems.push(...callProblems(where, "capture", hook.calls));
    }
    // Its GUI pages: each a path of plain segments under the plugin's, once, with a label a nav entry can show.
    const pages = new Set<string>();
    for (const page of m.gui?.pages ?? []) {
      if (!page || typeof page !== "object") { problems.push(`${at}: a page is { path, label }`); continue; }
      const where = `${at} page ${JSON.stringify(page.path)}`;
      if (!GUI_PATH.test(page.path ?? "")) problems.push(`${where}: a page's path is segments of lower-case words and hyphens`);
      if (pages.has(page.path)) problems.push(`${where}: two pages share the path`);
      pages.add(page.path);
      if (!page.label?.trim() || page.label.length > 40 || /[\r\n]/.test(page.label)) problems.push(`${where}: a label is one line of at most 40 characters`);
    }
  }
  return problems;
}

/**
 * The plugins OB1_PLUGINS enables, in the tree's order, each operation ready
 * to serve. Throws, naming what is wrong, on a manifest the tree should not
 * hold or a name that is no plugin's — the server does not start on it, and
 * preflight says so first (pluginProblem).
 */
export function loadPlugins(raw: string | undefined, registry: readonly PluginManifest[] = PLUGINS): LoadedPlugin[] {
  const problems = manifestProblems(registry);
  if (problems.length) throw new Error(`a plugin manifest is malformed (plugins/): ${problems.join("; ")}`);
  const names = pluginNames(raw);
  const known = new Set(registry.map((m) => m.name));
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length) throw new Error(`OB1_PLUGINS names ${unknown.map((n) => JSON.stringify(n)).join(", ")}, which ${unknown.length === 1 ? "is no plugin" : "are no plugins"} in this build (known: ${[...known].join(", ") || "none"})`);
  const twice = names.filter((n, i) => names.indexOf(n) !== i);
  if (twice.length) throw new Error(`OB1_PLUGINS names ${JSON.stringify(twice[0])} twice`);
  return registry.filter((m) => names.includes(m.name)).map((m) => ({
    name: m.name,
    title: m.title,
    description: m.description,
    pages: (m.gui?.pages ?? []).map((p) => ({ path: p.path, label: p.label })),
    hooks: Object.entries(m.hooks ?? {}).map(([name, hook]) => ({ plugin: m.name, name, path: `/hooks/${m.name}/${name}`, description: hook.description, calls: [...(hook.calls ?? [])], handler: hook.handler })),
    operations: Object.entries(m.operations).map(([key, op]): LoadedOp => ({
      plugin: m.name,
      key,
      tool: toolNameOf(m.name, key),
      scope: op.scope,
      method: op.method,
      path: `/v1/plugins/${m.name}${op.path}`,
      title: op.title,
      description: op.description,
      annotations: { ...(op.scope === "read" ? { readOnlyHint: true } : {}), ...op.annotations, ...(op.workflow !== undefined && m.workflows![op.workflow].idempotent ? { idempotentHint: true } : {}) },
      calls: [...(op.calls ?? [])],
      shape: op.input,
      input: z.object(op.input),
      output: z.object(op.output),
      ...(op.workflow === undefined ? { handler: op.handler } : { workflow: loadedWorkflow(m, op.workflow) }),
    })),
  }));
}

/** A workflow as its manifest, already found sound, declares it. */
function loadedWorkflow(m: PluginManifest, name: string): LoadedWorkflow {
  const d = m.workflows![name];
  return { name, path: triggerPathOf(m.name, name), deadlineSeconds: d.deadlineSeconds ?? DEFAULT_DEADLINE_S, idempotent: d.idempotent === true };
}

/** What is wrong with OB1_PLUGINS, or null: loadPlugins' refusal as a sentence, for preflight. */
export function pluginProblem(raw: string | undefined, registry: readonly PluginManifest[] = PLUGINS): string | null {
  try {
    loadPlugins(raw, registry);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export type OpDeps = { core: Core; principal: Principal; track?: CallOptions["track"] };

/**
 * The handler's context for one call of `plugin`'s operation or hook: the
 * caller; the core reached as the caller within the bound of its scope and the
 * declaration's (core/bound.ts, SMD-5498), so a call the declaration does not
 * list, or one past the bound's scope, is refused and the rest run with the
 * bound's scope; and the plugin's own tables.
 */
export function contextFor(plugin: string, { core, principal, track }: OpDeps, declared: Declaration): PluginContext {
  const bound = boundOf(principal, declared);
  // Open until closeContext: an operation's context closes as its handler settles, so a ctx.call through one a
  // plugin kept past its request (module state, a timer) reaches the core no more with that request's caller and
  // bound (SMD-5498 PR 1 review pass 1). Only ctx.call closes: ctx.db, ctx.model and ctx.caller stay the caller's.
  let open = true;
  // The caller as the core sees it on a call: its name, key and agent on the audit row, the bound's scope.
  const acting = bound ? ({ ...principal, scope: bound.scope } as Principal) : principal;
  const ctx: PluginContext = {
    // Read when the handler asks, so an operation that touches no table never reaches the store.
    db: { tx: (fn) => core.pluginTx(plugin, fn) },
    caller: {
      name: principal.name, scope: principal.scope as PluginScope, ...(principal.agentId ? { agentId: principal.agentId } : {}),
      ...(principal.agentId === undefined && principal.agentUnresolved ? { unattributed: principal.agentUnresolved } : {}),
      trust: (declared?: Trust | null) => core.trustOf(principal, declared ?? null) as Promise<Trust | null>,
      kind: () => core.kindOf(principal) as Promise<Trust | null>,
    },
    // The brain's model, as the caller for this plugin (core/model.ts): the gate reads the caller's key and the plugin.
    model: { chat: (req) => core.pluginChat({ actor: principal.name, plugin }, req) },
    bound: bound ? { scope: bound.scope, calls: [...bound.calls] } : null,
    call: async <K extends ToolName>(name: K, input: unknown) => {
      // Answered, never thrown: a call from a timer would reject with no one to catch it, and an unhandled rejection
      // stops the server and every client with it (SMD-5498 PR 1 review pass 2).
      if (!open) {
        console.error(`ctx.call: ${plugin} called ${String(name)} through a context kept past its request; refused CONTEXT_CLOSED`);
        return { ok: false as const, refusal: { code: "CONTEXT_CLOSED" as const, retryable: false as const, call: name } };
      }
      // The type admits a tool name alone; a plugin that casts past it is told, not served.
      if (!TOOL_NAMES.includes(name)) throw new Error(`ctx.call: ${JSON.stringify(name)} is no core operation`);
      const allowed = boundAllows(bound, name);
      // Logged here, for a plugin's own call as for an SDK helper's: a plugin may answer a refusal as something else
      // (the example answers a refused fetch NO_SUCH_THOUGHT), and only the log then says a declaration is missing
      // (SMD-5498 PR 1 review pass 3).
      if (allowed === "undeclared") {
        console.error(`ctx.call: ${plugin} called ${name}, which its operation or hook does not list in calls; refused CALL_NOT_DECLARED`);
        return { ok: false as const, refusal: { code: "CALL_NOT_DECLARED" as const, retryable: false as const, call: name } };
      }
      if (allowed === "scope") {
        console.error(`ctx.call: ${plugin} called ${name}, past its bound's ${bound?.scope ?? "missing"} scope; refused FORBIDDEN`);
        return { ok: false as const, refusal: { code: "FORBIDDEN" as const, retryable: false as const, needs: scopeOf(name) } };
      }
      const parsed = z.object(SPECS[name].inputSchema).strict().safeParse(input);
      if (!parsed.success) return { ok: false as const, refusal: { code: "REFUSED_INPUT" as const, retryable: false as const, issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })) } };
      // The plugin rides as an option, never an input field (SMD-3665 PR 2): 117 reads it off the envelope.
      return (CALLS[name] as (...args: unknown[]) => Promise<unknown>)(core, acting, parsed.data, { track, plugin }) as never;
    },
  };
  CLOSERS.set(ctx, () => { open = false; });
  return ctx;
}

/** Each open context's close: closeContext ends one, so a context kept past its request calls nothing. */
const CLOSERS = new WeakMap<PluginContext, () => void>();

/** Closes a context made by contextFor: a later ctx.call through it answers CONTEXT_CLOSED. runOperation closes each as its handler settles. */
export function closeContext(ctx: PluginContext): void {
  CLOSERS.get(ctx)?.();
}

/**
 * One call of an enabled operation, its input already held to its schema: the
 * handler's answer, a success held to the output schema the document promises
 * (a value that does not fit is the plugin's fault, thrown) and a refusal to a
 * status and a code a client can read. An operation a workflow implements
 * answers UNAVAILABLE, with nothing run: no server starts one yet.
 */
export async function runOperation(op: LoadedOp, deps: OpDeps, input: unknown): Promise<PluginOutcome<Record<string, unknown>>> {
  if (op.workflow) return { ok: false, refusal: { status: 503, code: "UNAVAILABLE", message: "a workflow implements this operation, and this brain starts none yet; nothing ran", retryable: true } };
  const ctx = contextFor(op.plugin, deps, op);
  let out: Awaited<ReturnType<HandlerOperation["handler"]>>;
  try {
    out = await op.handler(ctx, input as never);
  } finally {
    closeContext(ctx);
  }
  if (!out.ok) {
    const { status, code } = out.refusal;
    if (!REFUSAL_STATUSES.has(status) || !REFUSAL_CODE.test(code)) throw new Error(`${op.tool} refused with status ${status} and code ${JSON.stringify(code)}: a refusal is 400, 403, 404, 409, 422 or 503 with an UPPER_CASE code`);
    // Retryable for a 503 alone, on either transport: the others are the
    // plugin's answer to this input; a 503 says a service it needs did not
    // answer, so the same call may succeed later (SMD-1992). Last, so a fact
    // of the plugin's own cannot say otherwise.
    return { ok: false, refusal: { ...out.refusal, retryable: status === 503 } };
  }
  const value = op.output.safeParse(out.value);
  const refused = (error: z.ZodError) => error.issues.map((i) => `${i.path.map(String).join(".") || "(value)"} ${i.message}`).join("; ");
  if (!value.success) throw new Error(`${op.tool} answered a value its output schema refuses: ${refused(value.error)}`);
  // The MCP SDK holds the held value to the schema again; one a step changed
  // past it (a pipe, a codec, a preprocess the load check cannot see) would
  // answer REST and fail MCP. Held twice here, both transports answer alike.
  const again = op.output.safeParse(value.data);
  if (!again.success) throw new Error(`${op.tool} answered a value its output schema changes into one it refuses: ${refused(again.error)}`);
  return { ok: true, value: value.data };
}

/**
 * The webhooks the REST core serves (SMD-2310): those of the plugins OB1_HOOKS
 * names, each also enabled in OB1_PLUGINS — a plugin's operations can be on
 * with its inbound endpoint off, never the other way. Throws, naming it, on a
 * name that is no enabled plugin or one with no hook, as loadPlugins does on
 * OB1_PLUGINS: the server does not start on it.
 */
export function enabledHooks(enabled: readonly LoadedPlugin[], raw: string | undefined): LoadedHook[] {
  const names = pluginNames(raw);
  const byName = new Map(enabled.map((p) => [p.name, p]));
  const bad = names.filter((n) => !byName.get(n)?.hooks.length);
  if (bad.length) throw new Error(`OB1_HOOKS names ${bad.map((n) => JSON.stringify(n)).join(", ")}, which ${bad.length === 1 ? "is" : "are"} no enabled plugin with a webhook (OB1_PLUGINS: ${enabled.map((p) => p.name).join(", ") || "none"})`);
  return enabled.filter((p) => names.includes(p.name)).flatMap((p) => p.hooks);
}

/**
 * The secrets OB1_HOOK_SECRETS gives the plugins' webhooks: `plugin=secret`
 * pairs separated by spaces, the first `=` the separator (a secret may hold
 * one). A pair with no `=`, an empty name or secret, or a name given twice is
 * refused, naming the pair's position and never its text.
 */
export function hookSecrets(raw: string | undefined): { secrets: Map<string, string>; problem: string | null } {
  const secrets = new Map<string, string>();
  const pairs = (raw ?? "").split(/\s+/).filter(Boolean);
  for (const [i, pair] of pairs.entries()) {
    const at = pair.indexOf("=");
    const name = at > 0 ? pair.slice(0, at) : "";
    const secret = at > 0 ? pair.slice(at + 1) : "";
    if (!name || !secret || !PLUGIN_NAME_RE.test(name)) return { secrets: new Map(), problem: `OB1_HOOK_SECRETS' entry ${i + 1} is not plugin=secret` };
    if (secrets.has(name)) return { secrets: new Map(), problem: `OB1_HOOK_SECRETS names ${JSON.stringify(name)} twice` };
    secrets.set(name, secret);
  }
  return { secrets, problem: null };
}

/** The caller a webhook runs as: `hook:<plugin>`, capture scope alone, no key behind it. */
export function hookPrincipal(plugin: string): Principal {
  return { name: `hook:${plugin}`, scope: "capture", keyHash: "" } as Principal;
}

/**
 * One delivery to an enabled webhook: the handler's answer, held to a status a
 * sender reads, a JSON object body and a boolean `verified` if it says one
 * (SMD-4083). A handler that answers otherwise is the plugin's fault, thrown.
 * Work it defers (SMD-2767) starts once that answer has been held — its body
 * serialised, so nothing after this fails it
 * — on the event loop's next turn, under `track` so the stop waits for it,
 * its failure handed to `deferredFault` as one bounded message. A handler
 * that throws, or answers what is refused, starts none of it, so its
 * sender's retry of the 500 does not run it twice; each deferral's
 * `discarded` runs instead, to undo what the handler did for it (onceById's
 * claim, given back) — awaited, within DISCARD_WAIT_MS, before the fault is
 * thrown, so the sender's retry of the 500 finds it undone. The answer is
 * returned as it was held — its status read once, its body as the JSON text
 * checked — for the route to write, so nothing read again can fail it after
 * its work has started.
 */
export async function runHook(hook: LoadedHook, deps: { core: Core; secret: string; track?: CallOptions["track"]; deferredFault?: (message: string) => void }, request: HookRequest): Promise<HookReply> {
  const ctx = contextFor(hook.plugin, { core: deps.core, principal: hookPrincipal(hook.plugin), track: deps.track }, { scope: "capture", calls: hook.calls });
  // The core's settings as this delivery finds them, read only by a hook that asks.
  const core = deps.core;
  const deferredFault = deps.deferredFault ?? ((message: string) => console.error(`hook ${hook.path} deferred fault: ${message}`));
  const start = (work: () => Promise<unknown>, what: "work" | "discard" = "work", late = false): Promise<void> => {
    // The next turn, not a microtask: one queued now would run before the
    // answer is written, and work that spins before its first await would
    // hold the sender's 2xx (review pass 1, measured on Bun 1.4.0). What the
    // socket takes at once is written by then; a large answer's tail may
    // still wait on work that spins (review pass 2).
    // Work, which runs after the answer, starts a trace of its own linked to the delivery's request, as a job's body
    // does; a discard runs before a failed delivery's 500, inside its request, so it stays that request's child (SMD-1849 PR 2d).
    // So too its model calls: work's are background, as a job's are, though the request's context started it — nobody
    // waits on them — and a discard's stay the request's, live, but for one deferred after the handler failed, from a
    // timer it left (`late`), which the 500 does not wait on (SMD-3379 PR 2a, review passes 1 and 2).
    const run = () =>
      new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => withSpan(`defer ${hook.plugin}`, { root: what === "work", attributes: { "ob1.plugin": hook.plugin, "ob1.defer": what } }, () => (what === "work" || late ? asBackground(work) : work())))
        .then(
          () => undefined,
          (err) => {
            // Never a rejection: one left unhandled stops the process, and with it every client.
            try {
              deferredFault(`${what === "discard" ? "discard: " : ""}${String(failure(err).message).replace(/\s+/g, " ")}`.slice(0, 300));
            } catch {
              // A log that throws loses the line, not the server.
            }
          },
        );
    // Counted from now, so the stop finds no gap between the request and its work.
    return deps.track ? deps.track(run) : run();
  };
  // Held until the answer is: a handler that fails defers nothing, and runs each deferral's `discarded` instead.
  const pending: { work: () => Promise<unknown>; discarded?: () => Promise<unknown> }[] = [];
  let outcome: "held" | "answered" | "failed" = "held";
  const defer = (work: () => Promise<unknown>, discarded?: () => Promise<unknown>) => {
    // A function, so the work starts under the tracker and a throw before its first await is caught too.
    if (typeof work !== "function" || (discarded !== undefined && typeof discarded !== "function")) throw new Error(`${hook.path}: ctx.defer takes functions that start the work`);
    if (outcome === "held") pending.push({ work, discarded });
    else if (outcome === "answered") void start(work);
    // Deferred after its handler failed (a timer it left): never its work.
    else if (discarded) void start(discarded, "discard", true);
  };
  let reply: HookReply;
  try {
    const answer = await hook.handler({ call: ctx.call, db: ctx.db, secret: deps.secret, get captureSeconds() { return core.captureSeconds(); }, defer }, request);
    // Each read once: what is checked is what is written (review pass 3).
    const status = answer?.status;
    const body = answer?.body;
    const verified = answer?.verified;
    if (!answer || !HOOK_STATUSES.has(status)) throw new Error(`${hook.path} answered status ${status}: a webhook answers 200, 202, 204, 400, 401, 403, 404, 409, 413, 422 or 503`);
    if (body !== undefined && !isRecord(body)) throw new Error(`${hook.path} answered a body that is not a JSON object`);
    // Whether the handler verified its sender, apart from the status (SMD-4083): true or false, or left out for false.
    if (verified !== undefined && typeof verified !== "boolean") throw new Error(`${hook.path} answered verified ${typeof verified}: a webhook's verified is true, false or left out`);
    // Serialised here, so a body JSON cannot write (a BigInt, a cycle) is this
    // hook's fault before its work starts, not the route's after (review pass 2).
    const text = status === 204 ? null : (body === undefined ? undefined : JSON.stringify(body)) ?? "{}";
    // The text, not the object: a toJSON that answers a string or null passes the object's check (review pass 4).
    if (text !== null && !text.startsWith("{")) throw new Error(`${hook.path} answered a body that is not a JSON object`);
    reply = { status, body, text, verified: verified === true };
  } catch (err) {
    outcome = "failed";
    const undo = pending.splice(0).flatMap(({ discarded }) => (discarded ? [start(discarded, "discard")] : []));
    // Before the 500, so a retry sent the moment it arrives finds the claim given back (review pass 3); bounded, so a store that hangs cannot hold it.
    if (undo.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(undo), new Promise<void>((resolve) => { timer = setTimeout(resolve, DISCARD_WAIT_MS); })]);
      clearTimeout(timer);
    }
    throw err;
  }
  outcome = "answered";
  for (const { work } of pending.splice(0)) void start(work);
  return reply;
}

/** How long a failed handler's 500 waits for its deferrals' discards: a claim's release is one short transaction. */
export const DISCARD_WAIT_MS = 5_000;

/** A webhook's answer as runHook held it: the status, the body, the body as the JSON text the route writes (null for a 204), and whether the handler said it verified the sender (SMD-4083). */
export type HookReply = { status: HookAnswer["status"]; body?: Record<string, unknown>; text: string | null; verified: boolean };

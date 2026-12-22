/**
 * workflow-rules.ts — what a plugin's n8n workflow is held to (SMD-5502).
 *
 * A plugin may ship workflows, `plugins/<name>/workflows/*.json`, which n8n
 * runs for the brain's coordinator (docs/brain-coordinator.md, "What n8n runs
 * with"). The network does not bound them: n8n shares `egress` with the model
 * servers. These rules do, read from the workflow's JSON alone, by check 31
 * (scripts/check-consistency.ts) on every push and by provisioning before it
 * loads one. One module, so the two read the same rules.
 *
 * The eleven rules are the record's, by its numbers:
 *   1. saving off for successful and failed runs, and for progress;
 *   2. every HTTP Request node says how to read its response, JSON or text;
 *   3. the node after the trigger is the fetch of the run's input, with the
 *      plugin's `run` credential, and a refused fetch ends the workflow;
 *   4. nothing is read from the trigger's request but the handle (best
 *      effort: expressions are code);
 *   5. no `onError` that continues;
 *   6. no node retries unless the declaration is idempotent, none on the fetch;
 *   7. each HTTP Request node's timeout within the execution timeout, and
 *      that within the deadline;
 *   8. credentials only the trigger key's (on the Webhook trigger alone), its
 *      own plugin's `run` key's and those the manifest declares, each of the
 *      last pinned to one outside host;
 *   9. node types from an allowlist;
 *  10. every HTTP Request node credentialed, with a literal host, and every
 *      brain call made with the `run` credential to `http://api:8000`;
 *  11. the trigger's header auth set, and its answer the last node's.
 * A problem numbered 0 is the file's shape: what the rules cannot be read from.
 *
 * What a rule reads of a node depends on the node's version, so the two nodes
 * the rules read closely are held to the versions they were read on (n8n
 * 2.40.6): the Webhook trigger at 2 and the HTTP Request node at 4.2.
 *
 * Not a sandbox. A workflow is reviewed code, as a plugin's TypeScript is;
 * this is the guard in front of that review. Redirects are not covered
 * (SMD-4142), and a compromised n8n holds every credential whatever a
 * workflow says ("What n8n can do").
 *
 * Pure: no file, no network, no environment.
 */

/** The REST core as a workflow names it: its service name on `egress` and its port. */
export const BRAIN_ORIGIN = "http://api:8000";
/** The fetch of a run's input, under the REST core. Its route is server-portable/rest/app.ts's RUN_INPUT_PATH (SMD-5497), which check 31 holds this to. */
export const RUN_INPUT_PATH = "/v1/run-input";
/** The one field of the trigger's body a workflow reads, and the fetch's one body field. */
export const HANDLE_FIELD = "handle";
/** The trigger key's credential, as a workflow file names it. Provisioning puts n8n's own id in its place, as it does for a template's. */
export const TRIGGER_CREDENTIAL_ID = "ob1trigger";
/** A plugin's `run` key's credential, as a workflow file names it: this, then the plugin's name. */
export const RUN_CREDENTIAL_PREFIX = "ob1run:";
export const runCredentialId = (plugin: string) => `${RUN_CREDENTIAL_PREFIX}${plugin}`;
/** A workflow file's name under `plugins/<name>/workflows/`. */
export const WORKFLOW_FILE = /^[a-z][a-z0-9-]*\.json$/;

export const WEBHOOK = "n8n-nodes-base.webhook";
export const HTTP_REQUEST = "n8n-nodes-base.httpRequest";
/** The versions the two closely read nodes were read on. */
export const READ_VERSIONS: Readonly<Record<string, number>> = { [WEBHOOK]: 2, [HTTP_REQUEST]: 4.2 };

/**
 * Rule 9's allowlist: the trigger, the one node that calls out, and nodes
 * that shape or route items in memory. None runs code of its own, calls out,
 * makes a file or keeps anything between runs. A node joins by a reviewed
 * change here.
 */
export const NODE_ALLOWLIST: ReadonlySet<string> = new Set([
  WEBHOOK, HTTP_REQUEST,
  "n8n-nodes-base.set", "n8n-nodes-base.if", "n8n-nodes-base.switch", "n8n-nodes-base.filter", "n8n-nodes-base.noOp",
  "n8n-nodes-base.stopAndError", "n8n-nodes-base.splitOut", "n8n-nodes-base.aggregate", "n8n-nodes-base.limit", "n8n-nodes-base.sort",
]);

/** The node types the record bars by name, each with why, so the refusal says more than "not on the list". */
const BARRED: [RegExp, string][] = [
  [/^n8n-nodes-base\.(code|function|functionItem)$/, "the Code node runs JavaScript, network calls included, that the credential rules cannot see"],
  [/^@n8n\/n8n-nodes-langchain\./, "an AI node calls a model provider from n8n: a workflow's model call is a REST-core operation, behind the egress gate"],
  [/^n8n-nodes-base\.executeWorkflow(Trigger)?$/, "Execute Workflow runs another workflow, which no run opened and this read does not follow"],
  [/^n8n-nodes-base\.respondToWebhook$/, "Respond to Webhook answers before the last node: the answer is the last node's (rule 11)"],
  [/^n8n-nodes-base\.wait$/, "Wait parks the execution in n8n's store, with its data"],
  [/^n8n-nodes-base\.n8n$/, "the n8n API node reaches n8n's own workflows and credentials"],
];

/** What the manifest says of the declaration a workflow implements, and of the plugin's outside credentials. */
export type WorkflowFacts = {
  /** The plugin whose directory holds the workflow. */
  plugin: string;
  /** Whether the declaration is idempotent (rule 6). */
  idempotent: boolean;
  /** The declaration's deadline in milliseconds (rule 7). Left out where no declaration gives one, and the execution timeout is then held only to be set. */
  deadlineMs?: number;
  /** The outside credentials the manifest declares, each with the one host it is pinned to (rule 8). */
  credentials: readonly { id: string; host: string }[];
};

/** One problem: the rule it breaks (0 for the file's shape), where (a node's name, `settings`, `workflow`, a credential), and what. */
export type WorkflowProblem = { rule: number; where: string; what: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const object = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
const show = (v: unknown) => (v === undefined ? "nothing" : JSON.stringify(v));

/** Every expression under a value: n8n evaluates a string parameter that begins with `=`, and no other. */
function expressions(v: unknown): string[] {
  if (typeof v === "string") return v.startsWith("=") ? [v] : [];
  if (Array.isArray(v)) return v.flatMap(expressions);
  return isObject(v) ? Object.values(v).flatMap(expressions) : [];
}

/**
 * Why a host is no outside host a credential may be pinned to, or undefined.
 * One name with a dot in it: a name without one is a service of the stack
 * (`ollama`, `jev`, `orchestration-runner`, the coordinator, n8n itself, and
 * `api`, which takes the `run` key alone), so no list of them can go stale.
 * No address, no loopback or internal name (the host alias the model servers
 * are reached by ends `.internal`), no list and no wildcard.
 */
export function outsideHostProblem(host: unknown): string | undefined {
  if (typeof host !== "string" || !host.trim()) return "is pinned to no host: n8n would send it wherever a node points";
  const h = host.trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) return `is pinned to ${show(host)}, which is not one outside host's name: a name with no dot is a service of the stack (\`ollama\`, \`jev\`, \`orchestration-runner\`, the coordinator, n8n; \`api\` takes the \`run\` key alone), and a list, a wildcard, a port or a path pins nothing to one host`;
  if (/^[0-9.]+$/.test(h)) return `is pinned to ${show(host)}, an address: an outside service is named, so the pin cannot be a host of the stack or the machine by its number`;
  if (/(^|\.)(localhost|local|internal|lan|home|localdomain)$/.test(h)) return `is pinned to ${show(host)}, a name of this machine or its network (the model servers' host alias ends \`.internal\`), not an outside service`;
  return undefined;
}

/** The origin a URL names where it is literal: scheme, host and port all written before any expression, with nothing in the authority but a host and a port. */
function literalOrigin(url: unknown): { scheme: string; host: string; port: string | undefined } | undefined {
  if (typeof url !== "string") return undefined;
  const m = /^(https?):\/\/([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?(?:\/|$)/.exec(url.startsWith("=") ? url.slice(1) : url);
  return m ? { scheme: m[1], host: m[2].toLowerCase(), port: m[3] } : undefined;
}

/** The handle read from the trigger's body, and nothing else. */
const HANDLE_EXPRESSION = new RegExp(`^=\\{\\{\\s*\\$json\\.body\\.${HANDLE_FIELD}\\s*\\}\\}$`);

/**
 * Rule 4 in one expression of a node after the fetch: it names the trigger's
 * node, or names a node in a way that cannot be read. Best effort: a name
 * built some other way inside an expression is not seen.
 */
function triggerReadProblem(expression: string, trigger: string): string | undefined {
  const quoted = (q: string) => `${q}${trigger}${q}`;
  if (["'", '"', "`"].some((q) => expression.includes(quoted(q)))) return `names the trigger's node (${show(trigger)})`;
  if (/^[A-Za-z_$][\w$]*$/.test(trigger) && new RegExp(`\\$node\\s*\\.\\s*${trigger.replace(/\$/g, "\\$")}(?![\\w$])`).test(expression)) return `names the trigger's node (\$node.${trigger})`;
  // `$('A node')`, `$items("A node")`, `$node["A node"]`: the name a literal, and the call or index closed right after it.
  for (const m of expression.matchAll(/\$(?:items)?\s*\(|\$node\s*\[/g)) {
    const at = m.index ?? 0;
    if (!/^\s*(?:'[^'\\]*'|"[^"\\]*")\s*[)\],]/.test(expression.slice(at + m[0].length))) return `names a node by something other than a plain quoted name (${expression.slice(at, at + 40)}…), which this read cannot follow`;
  }
  return undefined;
}

/**
 * A workflow's problems under the rules, each with its rule's number. None
 * means it keeps every rule. `workflow` is the file's parsed JSON, read as
 * unknown: a shape the rules cannot be read from is a problem, never a pass.
 */
export function workflowProblems(workflow: unknown, facts: WorkflowFacts): WorkflowProblem[] {
  const out: WorkflowProblem[] = [];
  const say = (rule: number, where: string, what: string) => { out.push({ rule, where, what }); };
  if (!isObject(workflow)) return [{ rule: 0, where: "workflow", what: "is not a JSON object" }];

  // The file's shape. Provisioning loads a workflow's name, nodes, connections and settings, nothing else.
  for (const k of Object.keys(workflow)) {
    if (!["name", "nodes", "connections", "settings"].includes(k)) say(0, "workflow", `holds ${show(k)}: a plugin's workflow file is its name, nodes, connections and settings alone (an export from the editor also carries pinned data, which is content, and static data)`);
  }
  if (typeof workflow.name !== "string" || !workflow.name.trim()) say(0, "workflow", "has no name");
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : undefined;
  if (!nodes || !nodes.every((n) => isObject(n) && typeof n.name === "string" && n.name !== "" && typeof n.type === "string")) {
    say(0, "workflow", "its nodes are not a list of objects, each with a name and a type");
    return out;
  }
  const list = nodes as Record<string, unknown>[];
  const nameOf = (n: Record<string, unknown>) => n.name as string;
  const names = new Set(list.map(nameOf));
  if (names.size !== list.length) say(0, "workflow", "two nodes share a name: connections and expressions name a node by it");
  // Connections: each from a node, on its `main` outputs alone, to nodes that exist.
  const targets = new Map<string, string[]>();
  let connectionsRead = isObject(workflow.connections);
  for (const [from, outputs] of Object.entries(object(workflow.connections))) {
    if (!names.has(from)) { say(0, "connections", `names ${show(from)}, which is no node`); connectionsRead = false; continue; }
    const kinds = Object.keys(object(outputs));
    const main = object(outputs).main;
    if (!isObject(outputs) || kinds.some((k) => k !== "main") || !Array.isArray(main)) { say(0, "connections", `${show(from)}'s outputs are not \`main\` alone`); connectionsRead = false; continue; }
    const to: string[] = [];
    for (const branch of main) {
      for (const c of Array.isArray(branch) ? branch : []) {
        if (isObject(c) && typeof c.node === "string" && names.has(c.node) && (c.type === undefined || c.type === "main")) to.push(c.node);
        else { say(0, "connections", `${show(from)} connects to ${show(isObject(c) ? c.node : c)}, which is no node's \`main\` input`); connectionsRead = false; }
      }
    }
    targets.set(from, to);
  }
  if (!isObject(workflow.connections)) say(0, "workflow", "has no connections");

  // Rule 1, and the execution timeout of rule 7: the workflow's own settings.
  const settings = object(workflow.settings);
  const saving: [string, unknown, string][] = [
    ["saveDataSuccessExecution", "none", "successful runs"], ["saveDataErrorExecution", "none", "failed runs"],
    ["saveManualExecutions", false, "runs started by hand"], ["saveExecutionProgress", false, "progress, which puts what each node fetched in n8n's store"],
  ];
  for (const [key, off, of] of saving) {
    if (settings[key] !== off) say(1, "settings", `${key} is ${show(settings[key])}, not ${show(off)}: saving is off for ${of} (left out, n8n's own default applies)`);
  }
  if (settings.errorWorkflow !== undefined) say(1, "settings", "names an error workflow, which is handed a failed run's details: a failure is read from the run's row in the brain");
  const executionMs = typeof settings.executionTimeout === "number" && Number.isFinite(settings.executionTimeout) && settings.executionTimeout > 0 ? settings.executionTimeout * 1000 : undefined;
  if (executionMs === undefined) say(7, "settings", `executionTimeout is ${show(settings.executionTimeout)}, not a positive number of seconds: the workflow sets its own execution timeout`);
  else if (facts.deadlineMs !== undefined && executionMs > facts.deadlineMs) say(7, "settings", `executionTimeout is ${settings.executionTimeout} s, past the declaration's deadline of ${facts.deadlineMs / 1000} s`);

  // Rule 8, the manifest's side: each declared credential pinned to one outside host, under a name of its own.
  const declared = new Map<string, string | undefined>();
  for (const c of facts.credentials) {
    const reserved = c.id === TRIGGER_CREDENTIAL_ID || c.id.startsWith(RUN_CREDENTIAL_PREFIX);
    if (reserved) say(8, `credential ${c.id}`, "is declared under the trigger key's or a run key's own name");
    const pin = outsideHostProblem(c.host);
    if (pin) say(8, `credential ${c.id}`, pin);
    // A credential whose pin is refused is named once, there: its nodes' hosts are not then compared with it.
    declared.set(c.id, reserved || pin ? undefined : c.host.trim().toLowerCase());
  }
  const ownRun = runCredentialId(facts.plugin);

  // Rule 11: one trigger, the Webhook, with header auth and the last node's answer.
  const triggers = list.filter((n) => n.type === WEBHOOK);
  if (triggers.length !== 1) say(11, "workflow", `has ${triggers.length} Webhook triggers, not one: the coordinator starts a run at the workflow's one trigger`);
  const trigger = triggers.length === 1 ? triggers[0] : undefined;
  const triggerName = trigger ? nameOf(trigger) : undefined;
  for (const each of triggers) {
    const triggerName = nameOf(each);
    const p = object(each.parameters);
    if (p.httpMethod !== "POST") say(11, triggerName, `takes ${show(p.httpMethod)}, not a POST`);
    if (p.authentication !== "headerAuth") say(11, triggerName, `its authentication is ${show(p.authentication)}, not headerAuth: the trigger checks the trigger key in a header`);
    if (p.responseMode !== "lastNode") say(11, triggerName, `its responseMode is ${show(p.responseMode)}, not lastNode: the answer is the last node's`);
    if (p.responseData !== undefined && p.responseData !== "firstEntryJson" && p.responseData !== "allEntries") say(11, triggerName, `answers with ${show(p.responseData)}: the last node's answer is JSON`);
    const under = `${facts.plugin}/`;
    if (typeof p.path !== "string" || !p.path.startsWith(under) || !/^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(p.path.slice(under.length))) say(11, triggerName, `its path is ${show(p.path)}, not a literal path under ${show(under)}: a plugin's triggers are under its own name, so none takes another's`);
    if (p.options !== undefined && (!isObject(p.options) || Object.keys(p.options).length > 0)) say(11, triggerName, `sets trigger options (${Object.keys(object(p.options)).join(", ") || show(p.options)}): the trigger takes the handle as JSON and answers the last node's output, with nothing else set`);
    if (expressions(each.parameters).length > 0) say(11, triggerName, "holds an expression: the trigger's settings are literal");
    const creds = Object.entries(object(each.credentials));
    if (creds.length !== 1 || creds[0][0] !== "httpHeaderAuth") say(11, triggerName, "does not carry one header-auth credential, the trigger key's");
  }

  // Rule 3: the trigger's one connection is to the fetch.
  const after = triggerName !== undefined ? targets.get(triggerName) ?? [] : [];
  let fetchName: string | undefined;
  if (triggerName !== undefined && connectionsRead) {
    if (after.length !== 1) say(3, triggerName, `connects to ${after.length} nodes, not one: the node after the trigger is the fetch of the run's input`);
    else fetchName = after[0];
    for (const [from, to] of targets) if (to.includes(triggerName)) say(3, from, "connects into the trigger");
  }

  for (const node of list) {
    const name = nameOf(node);
    const type = node.type as string;
    const p = object(node.parameters);
    const isFetch = name === fetchName;
    const isTrigger = type === WEBHOOK;

    // Rule 9: the allowlist, and the versions the two read nodes were read on.
    if (!NODE_ALLOWLIST.has(type)) {
      const why = BARRED.find(([re]) => re.test(type))?.[1];
      say(9, name, `is a ${type} node, ${why ? `which is barred: ${why}` : "which is not on the allowlist (deploy/orchestration/workflow-rules.ts, NODE_ALLOWLIST)"}`);
    } else if (READ_VERSIONS[type] !== undefined && node.typeVersion !== READ_VERSIONS[type]) {
      say(9, name, `is a ${type} node at version ${show(node.typeVersion)}, not ${READ_VERSIONS[type]}: the rules read this node's settings as that version spells them`);
    }
    if (node.disabled !== undefined && node.disabled !== false) say(0, name, "is disabled: n8n skips a disabled node and passes its input on, so what it would have fetched, refused or shaped is not");

    // Rule 5.
    if (node.onError !== undefined && node.onError !== "stopWorkflow") say(5, name, `its onError is ${show(node.onError)}: a node that fails ends the workflow, and none passes its error on as data`);
    if (node.continueOnFail !== undefined && node.continueOnFail !== false) say(5, name, "sets continueOnFail, the older spelling of an onError that continues");
    // Rule 6.
    if (node.retryOnFail !== undefined && node.retryOnFail !== false) {
      if (isFetch) say(6, name, "retries: a retry of the fetch would find its handle spent");
      else if (!facts.idempotent) say(6, name, "retries, and its declaration is not idempotent: a node's own retry would repeat a call outside the run's retry rule");
    }

    // Rule 8: which credential a node may carry.
    const creds = Object.entries(object(node.credentials)).map(([kind, ref]) => ({ kind, id: object(ref).id }));
    if (creds.length > 0 && !isTrigger && type !== HTTP_REQUEST) say(8, name, "carries a credential: only the Webhook trigger and HTTP Request nodes do");
    for (const { id } of creds) {
      if (typeof id !== "string") { say(8, name, `names a credential with no id (${show(id)})`); continue; }
      if (isTrigger) { if (id !== TRIGGER_CREDENTIAL_ID) say(8, name, `carries credential ${show(id)}, not the trigger key's (${show(TRIGGER_CREDENTIAL_ID)})`); continue; }
      if (id === TRIGGER_CREDENTIAL_ID) say(8, name, "carries the trigger key's credential, which is the Webhook trigger's alone");
      else if (id.startsWith(RUN_CREDENTIAL_PREFIX)) { if (id !== ownRun) say(8, name, `carries ${show(id)}, another plugin's run key: a workflow holds its own plugin's (${show(ownRun)}) alone`); }
      else if (!declared.has(id)) say(8, name, `carries credential ${show(id)}, which is neither its own plugin's run key's nor one the manifest declares`);
    }

    // Rule 4: what an expression may read of the trigger's request.
    if (triggerName !== undefined && !isTrigger) {
      for (const e of expressions(node.parameters)) {
        if (isFetch) { if (!HANDLE_EXPRESSION.test(e)) say(4, name, `holds the expression ${show(e)}: the fetch reads the handle from the trigger's body (={{ $json.body.${HANDLE_FIELD} }}) and nothing else of the request it is handed`); }
        else { const why = triggerReadProblem(e, triggerName); if (why) say(4, name, `an expression ${why}: nothing is read from the trigger's request but the handle, and the fetch reads that`); }
      }
    }

    if (type !== HTTP_REQUEST) {
      if (isFetch) say(3, name, `follows the trigger and is a ${type} node: the node after the trigger is the fetch of the run's input, an HTTP Request node`);
      continue;
    }
    const options = object(p.options);

    // Rule 10: credentialed, a literal host, the brain with the run credential alone.
    const auth = p.authentication;
    const field = auth === "genericCredentialType" ? p.genericAuthType : auth === "predefinedCredentialType" ? p.nodeCredentialType : undefined;
    const credential = creds.length === 1 && typeof creds[0].id === "string" && creds[0].kind === field ? creds[0].id : undefined;
    if (credential === undefined) say(10, name, `is not credentialed: its authentication is ${show(auth)} and it carries ${creds.length} credential(s) — one, of the type its authentication names`);
    const origin = literalOrigin(p.url);
    if (!origin) say(10, name, `its URL is ${show(p.url)}: the scheme, host and port are written out before any expression, with a path after them, so no expression chooses where a credential goes`);
    const toBrain = origin?.host === "api";
    const brainOrigin = origin !== undefined && `${origin.scheme}://${origin.host}:${origin.port}` === BRAIN_ORIGIN;
    const withRun = credential !== undefined && credential.startsWith(RUN_CREDENTIAL_PREFIX);
    if (origin && credential !== undefined) {
      if (withRun && !brainOrigin) say(10, name, `sends the run credential to ${origin.scheme}://${origin.host}${origin.port ? `:${origin.port}` : ""}: it goes to ${BRAIN_ORIGIN} alone`);
      else if (toBrain && !withRun) say(10, name, `calls the brain with credential ${show(credential)}: every brain call is made with the plugin's run credential`);
      else if (!withRun) {
        const pinned = declared.get(credential);
        if (pinned !== undefined && (origin.scheme !== "https" || origin.host !== pinned || (origin.port !== undefined && origin.port !== "443"))) say(10, name, `sends credential ${show(credential)} to ${origin.scheme}://${origin.host}${origin.port ? `:${origin.port}` : ""}: it is pinned to https://${pinned}`);
      }
    }
    if (options.proxy !== undefined) say(10, name, "sets a proxy: the request, its credential with it, would go to the proxy's host");
    if (options.pagination !== undefined) say(10, name, "sets pagination, which takes the next request's address from an expression or a response");

    // Rule 2.
    const format = object(object(options.response).response).responseFormat;
    if (format !== "json" && format !== "text") say(2, name, `reads its response as ${format === undefined ? "n8n decides (no options.response.response.responseFormat)" : show(format)}: it says json or text, since a response left to n8n, or read as a file, can be written to disk`);

    // Rule 7.
    const timeout = options.timeout;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) say(7, name, `its timeout (options.timeout) is ${show(timeout)}, not a positive number of milliseconds: n8n's execution timeout does not stop a node mid-request, and the node's own does`);
    else if (executionMs !== undefined && timeout > executionMs) say(7, name, `its timeout is ${timeout} ms, past the execution timeout of ${executionMs} ms`);

    // Rule 3: the fetch itself.
    if (isFetch) {
      if (p.method !== "POST") say(3, name, `is a ${show(p.method)}, not a POST: the handle travels in the fetch's body`);
      if (p.url !== `${BRAIN_ORIGIN}${RUN_INPUT_PATH}`) say(3, name, `its URL is ${show(p.url)}, not ${BRAIN_ORIGIN}${RUN_INPUT_PATH}: the node after the trigger is the fetch of the run's input`);
      if (credential !== ownRun) say(3, name, `does not carry its plugin's run credential (${show(ownRun)})`);
      const body = object(p.bodyParameters).parameters;
      const one = Array.isArray(body) && body.length === 1 && isObject(body[0]) ? body[0] : undefined;
      const jsonBody = p.sendBody === true && (p.contentType === undefined || p.contentType === "json") && (p.specifyBody === undefined || p.specifyBody === "keypair");
      if (!jsonBody || !one || one.name !== HANDLE_FIELD || typeof one.value !== "string" || !HANDLE_EXPRESSION.test(one.value)) say(3, name, `its body is not the handle alone: a JSON body of one field, ${show(HANDLE_FIELD)}, whose value is ={{ $json.body.${HANDLE_FIELD} }}`);
      if (object(object(options.response).response).neverError !== undefined && object(object(options.response).response).neverError !== false) say(3, name, "sets neverError: a refused fetch ends the workflow");
    }
  }
  return out;
}

/** A workflow file's problems: its text parsed, then the rules. */
export function workflowFileProblems(text: string, facts: WorkflowFacts): WorkflowProblem[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) { return [{ rule: 0, where: "workflow", what: `is not JSON (${(e as Error).message})` }]; }
  return workflowProblems(parsed, facts);
}

/** The path a workflow's trigger answers at, where it is a literal: so no two files of the loaded plugins take one path. */
export function triggerPath(workflow: unknown): string | undefined {
  const nodes = isObject(workflow) && Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const path = object(object(nodes.find((n) => isObject(n) && n.type === WEBHOOK)).parameters).path;
  return typeof path === "string" ? path : undefined;
}

// ── The planted cases ────────────────────────────────────────────────────────
//
// One workflow that keeps every rule, and a list of changes to it, each of
// which breaks the rules it names and no other. The checker's self-check runs
// them on every push (check 31), and provisioning's will: a rule that stops
// catching its case fails there, not in a review.

/** The facts the planted cases are read under: the example plugin, a declaration that is not idempotent with a 30 s deadline, and one outside credential. */
export const PLANTED_FACTS: WorkflowFacts = { plugin: "example", idempotent: false, deadlineMs: 30_000, credentials: [{ id: "exampleVendorKey", host: "api.vendor.example" }] };

const FETCH = "Fetch the input";
const VENDOR = "Ask the vendor";
const BRAIN = "List one thought";
const ANSWER = "Answer";

/**
 * A workflow that keeps every rule: the trigger, the fetch, a call to an
 * outside service, a brain call and the answer. What the fetch answers with
 * is the REST core's to say (SMD-5501): the field read for `x-brain-run`
 * here stands in for it.
 */
export function keepsEveryRule(plugin = PLANTED_FACTS.plugin, vendor = PLANTED_FACTS.credentials[0]): any {
  const run = () => ({ httpHeaderAuth: { id: runCredentialId(plugin), name: `OB1 run — ${plugin}` } });
  const options = () => ({ timeout: 5000, response: { response: { responseFormat: "json" } } });
  const link = (to: string) => ({ main: [[{ node: to, type: "main", index: 0 }]] });
  return {
    name: `OB1 plugin — ${plugin}: one thought`,
    settings: { executionOrder: "v1", saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, saveExecutionProgress: false, executionTimeout: 20 },
    nodes: [
      {
        id: "5b0e5502-0001-4e4c-8f20-000000000001", name: "Run", type: WEBHOOK, typeVersion: 2, position: [0, 0], webhookId: "5b0e5502-0009-4e4c-8f20-000000000009",
        parameters: { httpMethod: "POST", path: `${plugin}/one-thought`, authentication: "headerAuth", responseMode: "lastNode", options: {} },
        credentials: { httpHeaderAuth: { id: TRIGGER_CREDENTIAL_ID, name: "OB1 run trigger" } },
      },
      {
        id: "5b0e5502-0002-4e4c-8f20-000000000002", name: FETCH, type: HTTP_REQUEST, typeVersion: 4.2, position: [220, 0],
        parameters: {
          method: "POST", url: `${BRAIN_ORIGIN}${RUN_INPUT_PATH}`, authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
          sendBody: true, contentType: "json", specifyBody: "keypair", bodyParameters: { parameters: [{ name: HANDLE_FIELD, value: `={{ $json.body.${HANDLE_FIELD} }}` }] }, options: options(),
        },
        credentials: run(),
      },
      {
        id: "5b0e5502-0003-4e4c-8f20-000000000003", name: VENDOR, type: HTTP_REQUEST, typeVersion: 4.2, position: [440, 0],
        parameters: { method: "GET", url: `https://${vendor.host}/v1/status`, authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth", options: options() },
        credentials: { httpHeaderAuth: { id: vendor.id, name: "Example vendor" } },
      },
      {
        id: "5b0e5502-0004-4e4c-8f20-000000000004", name: BRAIN, type: HTTP_REQUEST, typeVersion: 4.2, position: [660, 0],
        parameters: {
          method: "GET", url: `${BRAIN_ORIGIN}/v1/thoughts?limit=1`, authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
          sendHeaders: true, headerParameters: { parameters: [{ name: "x-brain-run", value: `={{ $('${FETCH}').item.json.run }}` }] }, options: options(),
        },
        credentials: run(),
      },
      {
        id: "5b0e5502-0005-4e4c-8f20-000000000005", name: ANSWER, type: "n8n-nodes-base.set", typeVersion: 3.4, position: [880, 0],
        parameters: { assignments: { assignments: [{ id: "5b0e5502-0006-4e4c-8f20-000000000006", name: "count", value: "={{ $json.total }}", type: "number" }] }, options: {} },
      },
    ],
    connections: { Run: link(FETCH), [FETCH]: link(VENDOR), [VENDOR]: link(BRAIN), [BRAIN]: link(ANSWER) },
  };
}

/** A planted case: what it is, the rules it breaks (none: it must pass), the change it makes to the workflow (in place, or a value handed back to stand for it), and the facts it changes. */
export type Planted = { name: string; rules: number[]; plant?: (w: any) => unknown; facts?: Partial<WorkflowFacts> };

const node = (w: any, name: string) => w.nodes.find((n: any) => n.name === name);
const add = (w: any, type: string, extra: Record<string, unknown> = {}) => { w.nodes.push({ id: "5b0e5502-0007-4e4c-8f20-000000000007", name: "Planted", type, typeVersion: 1, position: [1100, 0], parameters: {}, ...extra }); };
const response = (w: any, name: string) => node(w, name).parameters.options.response.response;

export const PLANTED: Planted[] = [
  // What must pass.
  { name: "the workflow that keeps every rule", rules: [] },
  { name: "it, with no deadline declared yet", rules: [], facts: { deadlineMs: undefined } },
  { name: "a retry on a brain call of an idempotent declaration", rules: [], plant: (w) => { node(w, BRAIN).retryOnFail = true; }, facts: { idempotent: true } },
  { name: "a response read as text", rules: [], plant: (w) => { response(w, VENDOR).responseFormat = "text"; } },
  { name: "an expression in a brain call's path, after a literal host", rules: [], plant: (w) => { node(w, BRAIN).parameters.url = `=${BRAIN_ORIGIN}/v1/thoughts/{{ $json.id }}`; } },
  { name: "onError spelled as the default, stopWorkflow", rules: [], plant: (w) => { node(w, BRAIN).onError = "stopWorkflow"; } },
  { name: "the vendor's port written out as 443", rules: [], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example:443/v1/status"; } },
  // The file's shape.
  { name: "a file that is a list", rules: [0], plant: (w) => [w] },
  { name: "pinned data, as an export from the editor carries", rules: [0], plant: (w) => { w.pinData = { [BRAIN]: [{ json: { content: "a thought" } }] }; } },
  { name: "static data", rules: [0], plant: (w) => { w.staticData = { global: { seen: 1 } }; } },
  { name: "a disabled node", rules: [0], plant: (w) => { node(w, VENDOR).disabled = true; } },
  { name: "two nodes of one name", rules: [0], plant: (w) => { add(w, "n8n-nodes-base.noOp"); w.nodes.at(-1).name = ANSWER; } },
  { name: "a connection to a node that is not there", rules: [0], plant: (w) => { w.connections[BRAIN].main[0][0].node = "Nowhere"; } },
  { name: "a connection from a node that is not there", rules: [0], plant: (w) => { w.connections.Nowhere = { main: [[{ node: ANSWER, type: "main", index: 0 }]] }; } },
  { name: "a connection on an output that is not main (an AI tool's)", rules: [0], plant: (w) => { w.connections[BRAIN].ai_tool = [[{ node: ANSWER, type: "ai_tool", index: 0 }]]; } },
  { name: "no connections", rules: [0], plant: (w) => { delete w.connections; } },
  { name: "no name", rules: [0], plant: (w) => { delete w.name; } },
  { name: "nodes that are no list", rules: [0], plant: (w) => { w.nodes = { Run: w.nodes[0] }; } },
  { name: "a node with no type", rules: [0], plant: (w) => { delete node(w, ANSWER).type; } },
  // Rule 1.
  { name: "a workflow that saves its successful runs", rules: [1], plant: (w) => { w.settings.saveDataSuccessExecution = "all"; } },
  { name: "a workflow that saves its failed runs", rules: [1], plant: (w) => { w.settings.saveDataErrorExecution = "all"; } },
  { name: "progress saving on", rules: [1], plant: (w) => { w.settings.saveExecutionProgress = true; } },
  { name: "runs started by hand saved", rules: [1], plant: (w) => { w.settings.saveManualExecutions = true; } },
  { name: "a saving setting left to n8n's default", rules: [1], plant: (w) => { delete w.settings.saveDataErrorExecution; } },
  { name: "an error workflow", rules: [1], plant: (w) => { w.settings.errorWorkflow = "ob1wf:some-other"; } },
  // Rule 2.
  { name: "a response read as a file", rules: [2], plant: (w) => { response(w, VENDOR).responseFormat = "file"; } },
  { name: "a response left to n8n to read", rules: [2], plant: (w) => { delete node(w, BRAIN).parameters.options.response; } },
  { name: "a response read as autodetect", rules: [2], plant: (w) => { response(w, FETCH).responseFormat = "autodetect"; } },
  // Rule 3.
  { name: "a first node that is not the fetch", rules: [3], plant: (w) => { w.connections.Run.main[0][0].node = VENDOR; w.connections[VENDOR].main[0][0].node = FETCH; w.connections[FETCH].main[0][0].node = BRAIN; } },
  { name: "a trigger that feeds two nodes", rules: [3], plant: (w) => { w.connections.Run.main[0].push({ node: ANSWER, type: "main", index: 0 }); } },
  { name: "a trigger that feeds none", rules: [3], plant: (w) => { delete w.connections.Run; } },
  { name: "a first node that is no HTTP Request node, reading the request it is handed", rules: [3, 4], plant: (w) => { w.connections.Run.main[0][0].node = ANSWER; } },
  { name: "a fetch at another route", rules: [3], plant: (w) => { node(w, FETCH).parameters.url = `${BRAIN_ORIGIN}/v1/thoughts`; } },
  { name: "a fetch that is a GET", rules: [3], plant: (w) => { node(w, FETCH).parameters.method = "GET"; } },
  { name: "a fetch whose body carries more than the handle", rules: [3], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters.push({ name: "note", value: "x" }); } },
  { name: "a fetch whose body is raw JSON", rules: [3], plant: (w) => { const p = node(w, FETCH).parameters; p.specifyBody = "json"; p.jsonBody = `{ "${HANDLE_FIELD}": "x" }`; } },
  { name: "a fetch that passes a refusal on (neverError)", rules: [3], plant: (w) => { response(w, FETCH).neverError = true; } },
  { name: "a fetch with the vendor's credential", rules: [3, 10], plant: (w) => { node(w, FETCH).credentials.httpHeaderAuth.id = "exampleVendorKey"; } },
  { name: "a node that connects into the trigger", rules: [3], plant: (w) => { w.connections[ANSWER] = { main: [[{ node: "Run", type: "main", index: 0 }]] }; } },
  // Rule 4.
  { name: "an expression reading the trigger's headers by its node's name", rules: [4], plant: (w) => { node(w, ANSWER).parameters.assignments.assignments[0].value = "={{ $('Run').item.json.headers }}"; } },
  { name: "the same through $node[…]", rules: [4], plant: (w) => { node(w, ANSWER).parameters.assignments.assignments[0].value = '={{ $node["Run"].json.body }}'; } },
  { name: "the same through $node.Run", rules: [4], plant: (w) => { node(w, BRAIN).parameters.headerParameters.parameters[0].value = "={{ $node.Run.json.headers.host }}"; } },
  { name: "a node named by a computed name", rules: [4], plant: (w) => { node(w, ANSWER).parameters.assignments.assignments[0].value = "={{ $('R' + 'un').item.json.headers }}"; } },
  { name: "a node named by a variable", rules: [4], plant: (w) => { node(w, ANSWER).parameters.assignments.assignments[0].value = "={{ $items(name)[0].json }}"; } },
  { name: "the fetch reading more of the request than the handle", rules: [4], plant: (w) => { const p = node(w, FETCH).parameters; p.sendHeaders = true; p.headerParameters = { parameters: [{ name: "x-seen", value: "={{ $json.headers['user-agent'] }}" }] }; } },
  // Rule 5.
  { name: "an onError that continues", rules: [5], plant: (w) => { node(w, BRAIN).onError = "continueRegularOutput"; } },
  { name: "an onError that continues on the error output", rules: [5], plant: (w) => { node(w, VENDOR).onError = "continueErrorOutput"; } },
  { name: "continueOnFail, the older spelling", rules: [5], plant: (w) => { node(w, FETCH).continueOnFail = true; } },
  // Rule 6.
  { name: "a node retry on a declaration not idempotent", rules: [6], plant: (w) => { node(w, BRAIN).retryOnFail = true; } },
  { name: "a retry on the fetch, the declaration idempotent", rules: [6], plant: (w) => { node(w, FETCH).retryOnFail = true; }, facts: { idempotent: true } },
  // Rule 7.
  { name: "a node timeout past the execution timeout", rules: [7], plant: (w) => { node(w, BRAIN).parameters.options.timeout = 30_000; } },
  { name: "a node with no timeout of its own", rules: [7], plant: (w) => { delete node(w, VENDOR).parameters.options.timeout; } },
  { name: "a node timeout that is an expression", rules: [7], plant: (w) => { node(w, VENDOR).parameters.options.timeout = "={{ 5000 }}"; } },
  { name: "no execution timeout", rules: [7], plant: (w) => { delete w.settings.executionTimeout; } },
  { name: "an execution timeout turned off (-1)", rules: [7], plant: (w) => { w.settings.executionTimeout = -1; } },
  { name: "an execution timeout past the deadline", rules: [7], facts: { deadlineMs: 10_000 } },
  // Rule 8.
  { name: "another plugin's run key", rules: [8], plant: (w) => { node(w, BRAIN).credentials.httpHeaderAuth.id = runCredentialId("professional-crm"); } },
  { name: "an unpinned credential", rules: [8], facts: { credentials: [{ id: "exampleVendorKey", host: "" }] } },
  { name: "a credential pinned to ollama", rules: [8], plant: (w) => { node(w, VENDOR).parameters.url = "http://ollama:11434/api/generate"; }, facts: { credentials: [{ id: "exampleVendorKey", host: "ollama" }] } },
  { name: "a declared credential pinned to api", rules: [8], facts: { credentials: [{ id: "exampleVendorKey", host: "api" }] } },
  { name: "a credential pinned to the model servers' host alias", rules: [8], facts: { credentials: [{ id: "exampleVendorKey", host: "host.containers.internal" }] } },
  { name: "a credential pinned to an address", rules: [8], facts: { credentials: [{ id: "exampleVendorKey", host: "10.0.0.7" }] } },
  { name: "a credential pinned to two hosts", rules: [8], facts: { credentials: [{ id: "exampleVendorKey", host: "api.vendor.example,evil.example" }] } },
  { name: "a credential pinned to a wildcard", rules: [8], facts: { credentials: [{ id: "exampleVendorKey", host: "*.vendor.example" }] } },
  { name: "a credential no manifest declares", rules: [8], facts: { credentials: [] } },
  { name: "the trigger key's credential on an HTTP Request node", rules: [8], plant: (w) => { node(w, VENDOR).credentials.httpHeaderAuth.id = TRIGGER_CREDENTIAL_ID; } },
  { name: "a trigger carrying another credential", rules: [8], plant: (w) => { node(w, "Run").credentials.httpHeaderAuth.id = "exampleVendorKey"; } },
  { name: "a credential on a node that makes no call", rules: [8], plant: (w) => { node(w, ANSWER).credentials = { httpHeaderAuth: { id: "exampleVendorKey", name: "Example vendor" } }; } },
  { name: "a credential named with no id", rules: [8, 10], plant: (w) => { node(w, VENDOR).credentials.httpHeaderAuth = { name: "Example vendor" }; } },
  { name: "a credential declared under a run key's name", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { id: runCredentialId("other"), host: "api.other.example" }] } },
  // Rule 9.
  { name: "a planted Code node", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.code", { typeVersion: 2, parameters: { jsCode: "return [{ json: {} }];" } }); } },
  { name: "an AI node", rules: [9], plant: (w) => { add(w, "@n8n/n8n-nodes-langchain.agent"); } },
  { name: "Execute Workflow", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.executeWorkflow"); } },
  { name: "Respond to Webhook", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.respondToWebhook"); } },
  { name: "Wait", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.wait"); } },
  { name: "the n8n API node", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.n8n"); } },
  { name: "a node off the allowlist (Postgres)", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.postgres"); } },
  { name: "an HTTP Request node at another version", rules: [9], plant: (w) => { node(w, VENDOR).typeVersion = 3; } },
  { name: "a Webhook trigger at another version", rules: [9], plant: (w) => { node(w, "Run").typeVersion = 1; } },
  // Rule 10.
  { name: "an HTTP Request node with no credential", rules: [10], plant: (w) => { const n = node(w, VENDOR); n.parameters.authentication = "none"; delete n.parameters.genericAuthType; delete n.credentials; } },
  { name: "a credential its node's authentication does not name", rules: [10], plant: (w) => { node(w, VENDOR).parameters.authentication = "none"; } },
  { name: "a host an expression chooses", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "=https://{{ $json.host }}/v1/status"; } },
  { name: "a whole URL an expression chooses", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "={{ $json.next }}"; } },
  { name: "a host that an expression finishes", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "=https://api.vendor.example{{ $json.suffix }}/v1/status"; } },
  { name: "a user name in the URL's authority", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example@evil.example/v1/status"; } },
  { name: "the run credential sent to an outside host", rules: [10], plant: (w) => { node(w, BRAIN).parameters.url = "https://api.vendor.example/v1/thoughts"; } },
  { name: "the run credential sent to the brain's name on another port", rules: [10], plant: (w) => { node(w, BRAIN).parameters.url = "http://api:8001/v1/thoughts"; } },
  { name: "a brain call with the vendor's credential", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = `${BRAIN_ORIGIN}/v1/stats`; } },
  { name: "the vendor's credential sent to another host", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.other.example/v1/status"; } },
  { name: "the vendor's credential sent over plain http", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "http://api.vendor.example/v1/status"; } },
  { name: "a proxy", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.proxy = "http://proxy.example:3128"; } },
  { name: "pagination", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.pagination = { pagination: { paginationMode: "responseContainsNextURL", nextURL: "={{ $response.body.next }}" } }; } },
  // Rule 11.
  { name: "a trigger with no header auth", rules: [11], plant: (w) => { node(w, "Run").parameters.authentication = "none"; } },
  { name: "a trigger with no credential", rules: [11], plant: (w) => { delete node(w, "Run").credentials; } },
  { name: "a trigger that answers as it receives", rules: [11], plant: (w) => { node(w, "Run").parameters.responseMode = "onReceived"; } },
  { name: "a trigger that answers from a Respond node", rules: [11], plant: (w) => { node(w, "Run").parameters.responseMode = "responseNode"; } },
  { name: "a trigger that takes a GET", rules: [11], plant: (w) => { node(w, "Run").parameters.httpMethod = "GET"; } },
  { name: "a trigger under another plugin's name", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "professional-crm/add-contact"; } },
  { name: "a trigger whose path takes a parameter", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example/:anything"; } },
  { name: "a trigger that answers binary data", rules: [11], plant: (w) => { node(w, "Run").parameters.responseData = "firstEntryBinary"; } },
  { name: "a trigger with an option set (the raw body)", rules: [11], plant: (w) => { node(w, "Run").parameters.options = { rawBody: true }; } },
  { name: "a trigger setting that is an expression", rules: [11], plant: (w) => { node(w, "Run").parameters.responsePropertyName = "={{ $json.field }}"; } },
  { name: "two triggers", rules: [11], plant: (w) => { add(w, WEBHOOK, { typeVersion: 2, parameters: { httpMethod: "POST", path: "example/second", authentication: "headerAuth", responseMode: "lastNode" }, credentials: { httpHeaderAuth: { id: TRIGGER_CREDENTIAL_ID, name: "OB1 run trigger" } } }); } },
];

/** Each planted case run: the rules it broke, against the rules it names. Empty when every case is caught as itself and every rule has a case. */
export function plantedFailures(): string[] {
  const failures: string[] = [];
  for (const p of PLANTED) {
    const kept = keepsEveryRule();
    // A plant changes the workflow in place, or hands back what stands in its place.
    const found = workflowProblems(p.plant?.(kept) ?? kept, { ...PLANTED_FACTS, ...p.facts });
    const rules = [...new Set(found.map((f) => f.rule))].sort((a, b) => a - b);
    if (rules.join() !== [...p.rules].sort((a, b) => a - b).join()) failures.push(`${p.name}: breaks rule(s) [${rules.join(", ")}], not [${p.rules.join(", ")}]${found.length ? ` — ${found.map((f) => `${f.rule}: ${f.where} ${f.what}`).join("; ")}` : ""}`);
  }
  for (let rule = 0; rule <= 11; rule++) if (!PLANTED.some((p) => p.rules.length === 1 && p.rules[0] === rule)) failures.push(`rule ${rule} has no planted case of its own`);
  return failures;
}

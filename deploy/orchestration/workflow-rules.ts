/**
 * workflow-rules.ts — what a plugin's n8n workflow is held to (SMD-5502).
 *
 * A plugin may ship workflows, `plugins/<name>/workflows/*.json`, which n8n
 * is to run for the brain's coordinator (docs/brain-coordinator.md, "What n8n
 * runs with"). The network does not bound them: n8n shares `egress` with the
 * model servers. These rules do, read from the workflow's JSON and what its
 * manifest declares (WorkflowFacts), with nothing run. Check 31
 * (scripts/check-consistency.ts) reads every workflow file against them, and
 * provisioning (provision.ts) reads an enabled plugin's before it loads one.
 * One module, so the two read the same rules, in the same words.
 *
 * The eleven rules are the record's, by its numbers:
 *   1. saving off for successful and failed runs, and for progress;
 *   2. every HTTP Request node says how to read its response, JSON or text;
 *   3. the node after the trigger is the fetch of the run's input, with the
 *      plugin's `run` credential, and a refused fetch ends the workflow;
 *   4. nothing is read from the trigger's request but the handle (best
 *      effort: expressions are code, and codeProblem says what one may hold);
 *   5. no `onError` that continues;
 *   6. no node retries unless the declaration is idempotent, none on the fetch;
 *   7. each HTTP Request node's timeout within the execution timeout, and
 *      that within the deadline;
 *   8. credentials only the trigger key's (on the Webhook trigger alone), its
 *      own plugin's `run` key's and those the manifest declares, each of the
 *      last pinned to one outside host;
 *   9. node types from an allowlist;
 *  10. every HTTP Request node credentialed, with a literal host, and every
 *      brain call made with the `run` credential to the REST core's run
 *      listener, `http://run.ob1.internal:8001` (SMD-5670);
 *  11. the trigger's header auth set, and its answer the last node's.
 * A problem numbered 0 is the file's shape, which stands for what belongs to
 * no one rule: a file the rules cannot be read from, a key they do not read,
 * a workflow's name that is not under its plugin's, two nodes of one name,
 * connections that cannot be read, a disabled node, two files that collide.
 *
 * A key the rules do not read is refused, not passed over, at the places
 * they read: the file, a workflow's settings, a node, the trigger's
 * parameters and an HTTP Request node's parameters, options and response
 * options each hold the keys listed below and no other. n8n gains settings
 * with each release, and one these rules never heard of must fail there, not
 * slip by. What sits under an allowed key, and the parameters of the nodes
 * that only shape items, are not read unless a rule says so. A key refused
 * among the trigger's parameters is rule 11's, one among an HTTP Request
 * node's parameters or options rule 10's, and an error workflow rule 1's;
 * any other is the file's shape.
 *
 * What a rule reads of a node depends on the node's version, so the two nodes
 * the rules read closely are held to the versions they were read on (n8n
 * 2.40.6's own node definitions): the Webhook trigger at 2 and the HTTP
 * Request node at 4.2.
 *
 * Not a sandbox. A workflow is reviewed code, as a plugin's TypeScript is;
 * this is the guard in front of that review. Of a redirect (SMD-4142) the
 * rules hold one thing: a node keeps its credential from one to another
 * origin (rule 10). By default the node follows the redirect itself, to
 * another host of the stack too. Where the credential is pinned to its host
 * in n8n, n8n refuses a redirect to another host outright (both run on
 * 2.40.6); the rules cannot see that pin, and provisioning makes it for a
 * plugin's `run` credential and refuses an outside one that has none. A
 * compromised n8n holds every credential whatever
 * a workflow says ("What n8n can do").
 *
 * Pure: no file, no network, no environment.
 */

/**
 * The REST core's name on the `runs` network, which a brain call's host is: every call a workflow makes with its `run`
 * credential is a run call, which the REST core serves on its run listener there alone, and its main listener, `api:8000`
 * on `egress`, refuses (SMD-5670; docs/brain-coordinator.md, "Inside the stack means n8n alone").
 */
export const BRAIN_HOST = "run.ob1.internal";
/** The REST core's run listener as a workflow names it: that host and its port. */
export const BRAIN_ORIGIN = `http://${BRAIN_HOST}:8001`;
/** The fetch of a run's input, under the REST core. The route is the REST core's to name, as RUN_INPUT_PATH in server-portable/rest/app.ts (SMD-5497), and check 31 fails if this is another. */
export const RUN_INPUT_PATH = "/v1/run-input";
/** The one field of the trigger's body a workflow reads, and the fetch's one body field. */
export const HANDLE_FIELD = "handle";
/** The trigger key's credential, as a workflow file names it: the `id` of the node's credential entry (its `name` is free). Provisioning puts n8n's own id in its place. */
export const TRIGGER_CREDENTIAL_ID = "ob1trigger";
/** The header the trigger key travels in: what provisioning writes into that credential, and what the coordinator's dispatch is to send (SMD-5504). The rules do not read it: it is in n8n's credential, not in a workflow's file. */
export const TRIGGER_HEADER = "x-ob1-trigger";
/** A plugin's `run` key's credential, as a workflow file names it (its `id`): this, then the plugin's name. */
export const RUN_CREDENTIAL_PREFIX = "ob1run:";
export const runCredentialId = (plugin: string) => `${RUN_CREDENTIAL_PREFIX}${plugin}`;
/** The type of the two credentials above: a key in a header. */
export const KEY_CREDENTIAL_TYPE = "httpHeaderAuth";
/** A workflow file's name under `plugins/<name>/workflows/`: lower-case words and figures joined by single hyphens, a letter first. */
export const WORKFLOW_FILE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*\.json$/;

export const WEBHOOK = "n8n-nodes-base.webhook";
export const HTTP_REQUEST = "n8n-nodes-base.httpRequest";
/** The versions the two closely read nodes were read on. */
export const READ_VERSIONS: Readonly<Record<string, number>> = { [WEBHOOK]: 2, [HTTP_REQUEST]: 4.2 };

/**
 * Rule 9's allowlist: the trigger, the one node that calls out, and nodes
 * that shape or route items in memory. In n8n 2.40.6 none of those runs
 * code of the workflow's, calls out or makes a file (a search of each one's
 * source). Sort is left off because its Code type runs JavaScript, and Stop
 * and Error because n8n writes its message, with whatever an expression put
 * in it, to its event log file (measured on 2.40.6). A node joins by a
 * reviewed change here.
 */
export const NODE_ALLOWLIST: ReadonlySet<string> = new Set([
  WEBHOOK, HTTP_REQUEST,
  "n8n-nodes-base.set", "n8n-nodes-base.if", "n8n-nodes-base.switch", "n8n-nodes-base.filter", "n8n-nodes-base.noOp",
  "n8n-nodes-base.splitOut", "n8n-nodes-base.aggregate", "n8n-nodes-base.limit",
]);

/** The node types barred by name, each with why, so the refusal says more than "not on the list". Read before the allowlist: a type here is refused even if it is ever listed there. */
const BARRED: [RegExp, string][] = [
  [/^n8n-nodes-base\.(code|function|functionItem)$/, "the Code node runs JavaScript, network calls included, that the credential rules cannot see"],
  [/^n8n-nodes-base\.sort$/, "Sort's Code type runs JavaScript, as the Code node does"],
  [/^n8n-nodes-base\.stopAndError$/, "Stop and Error ends a run with a message of the workflow's own making, which n8n writes to its event log: a workflow refuses through its last node's answer"],
  [/^@n8n\/n8n-nodes-langchain\./, "an AI node calls a model provider from n8n: a workflow's model call is a REST-core operation, behind the egress gate"],
  [/^n8n-nodes-base\.executeWorkflow(Trigger)?$/, "Execute Workflow runs another workflow, which no run opened and this read does not follow"],
  [/^n8n-nodes-base\.respondToWebhook$/, "Respond to Webhook answers before the last node: the answer is the last node's (rule 11)"],
  [/^n8n-nodes-base\.wait$/, "Wait parks the execution in n8n's store, with its data"],
  [/^n8n-nodes-base\.n8n$/, "the n8n API node reaches n8n's own workflows and credentials"],
];

// The keys each part of a workflow may hold. Anything else is a setting these rules do not read.
const FILE_KEYS = ["name", "nodes", "connections", "settings"];
const SETTING_KEYS = ["executionOrder", "saveDataSuccessExecution", "saveDataErrorExecution", "saveManualExecutions", "saveExecutionProgress", "executionTimeout"];
const NODE_KEYS = ["id", "name", "type", "typeVersion", "position", "parameters", "credentials", "webhookId", "notes", "notesInFlow", "disabled", "onError", "continueOnFail", "retryOnFail", "maxTries", "waitBetweenTries", "alwaysOutputData", "executeOnce"];
const TRIGGER_KEYS = ["httpMethod", "path", "authentication", "responseMode", "responseData", "options"];
const HTTP_KEYS = [
  "method", "url", "authentication", "genericAuthType", "nodeCredentialType", "sendQuery", "specifyQuery", "queryParameters", "jsonQuery",
  "sendHeaders", "specifyHeaders", "headerParameters", "jsonHeaders", "sendBody", "contentType", "specifyBody", "bodyParameters", "jsonBody", "body", "rawContentType", "options",
];
const HTTP_OPTION_KEYS = ["timeout", "response", "redirect", "lowercaseHeaders", "queryParameterArrays", "sendCredentialsOnCrossOriginRedirect"];
const HTTP_RESPONSE_KEYS = ["responseFormat", "fullResponse", "neverError", "outputPropertyName"];
/** The HTTP Request options refused by name whatever their value, each with why. */
const HTTP_OPTION_WHY: Readonly<Record<string, string>> = {
  proxy: "the request, its credential with it, would go to the proxy's host",
  batching: "the node waits between batches inside one run of itself, past its own timeout and the execution's",
  pagination: "it takes the next request's address from an expression or a response",
  allowUnauthorizedCerts: "with certificates unchecked, the credential goes to whoever answers at the host's name",
};
/** The generic credential types the HTTP Request node knows at 4.2 (n8n's source). Under any other name it loads no credential and sends the request bare. */
const GENERIC_AUTH_TYPES = ["httpBasicAuth", "httpBearerAuth", "httpDigestAuth", "httpHeaderAuth", "httpQueryAuth", "httpCustomAuth", "httpTemplatedCustomAuth", "oAuth1Api", "oAuth2Api"];
/**
 * The `$` names an expression may use after the fetch: the node's own input,
 * its place in the run, a clock, and helpers. Beside them a node is named as
 * `$('Its name')`. No other `$` name is taken: `$node`, `$items`, `$item`,
 * `$getPairedItem` and `$evaluateExpression` are n8n's ways to any node's
 * data, the trigger's among them (run on 2.40.6: `$node`, `$items` and
 * `$item(0)[…]` each read it), and `$execution`, `$env`, `$secrets` and
 * `$vars` reach what a run keeps or n8n's own secrets.
 */
export const EXPRESSION_NAMES = ["$json", "$input", "$itemIndex", "$runIndex", "$now", "$today", "$if", "$ifEmpty", "$max", "$min", "$jmespath"];
/** The words an expression may use: the language's literals, and four of its operators that are spelled as words. */
export const EXPRESSION_WORDS = ["true", "false", "null", "undefined", "typeof", "new", "instanceof", "in"];
/** Of those, the operators: a `/` after one would begin a pattern, not divide. */
const OPERATOR_WORDS = ["typeof", "new", "instanceof", "in"];
/** The globals an expression may name: values and makers of values. None hands back a workflow's data, runs text as code or calls out. */
export const EXPRESSION_GLOBALS = ["Math", "JSON", "Object", "Array", "String", "Number", "Boolean", "Date", "DateTime", "RegExp", "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "Infinity", "NaN"];
/**
 * The names an arrow function's parameter may take. Any free name in an
 * expression is looked up on n8n's data object, and each of these is nothing
 * there (run on 2.40.6), so one read where no arrow gives it a value is
 * `undefined`. That is why a parameter is not any name: a list needs no
 * reading of which arrow a name belongs to.
 */
export const EXPRESSION_PARAMETERS = ["a", "b", "i", "x", "it", "item", "key", "value", "acc", "entry", "index", "row", "el"];
/** The names refused under a rule of their own, each with why. Any other name off the lists is rule 4's. */
const NAME_WHY: Readonly<Record<string, [number, string]>> = {
  $execution: [1, "through which a workflow can set data n8n keeps with the run"],
  $env: [8, "n8n's own environment: what a workflow holds of a secret is its credentials, each pinned to its host"],
  $secrets: [8, "n8n's secret stores: what a workflow holds of a secret is its credentials, each pinned to its host"],
  $vars: [8, "n8n's own variables: what a workflow holds of a secret is its credentials, each pinned to its host"],
};

/** What a manifest's declaration of a workflow says here (server-portable/plugin-workflows.ts). */
type Declared = { deadlineSeconds?: number; idempotent?: boolean };

/** What the manifest says of the declaration a workflow implements, and of the plugin's outside credentials. */
export type WorkflowFacts = {
  /** The plugin whose directory holds the workflow. */
  plugin: string;
  /** The workflow's name, as the manifest declares it: its trigger's path is `<plugin>/<name>` (rule 11). Left out where none does. */
  workflow?: string;
  /** Whether the declaration is idempotent (rule 6). */
  idempotent: boolean;
  /** The declaration's deadline in milliseconds (rule 7). Left out where no declaration gives one, and the execution timeout is then held only to be set. */
  deadlineMs?: number;
  /** The outside credentials the manifest declares, each with the one host it is pinned to (rule 8). */
  credentials: readonly { id: string; host: string }[];
};

/**
 * The facts of the declaration that says least: not idempotent, no outside
 * credential, no deadline, no name.
 */
export const leastFacts = (plugin: string): WorkflowFacts => ({ plugin, idempotent: false, credentials: [] });

/**
 * The facts of a declared workflow (SMD-5503). `defaultDeadlineS` is the
 * deadline of a declaration that names none. No outside credential: a
 * manifest cannot declare one yet.
 */
export const factsOf = (plugin: string, workflow: string, d: Declared, defaultDeadlineS: number): WorkflowFacts =>
  ({ plugin, workflow, idempotent: d.idempotent === true, deadlineMs: (d.deadlineSeconds ?? defaultDeadlineS) * 1000, credentials: [] });

/** One problem: the rule it breaks (0 for the file's shape), where (a node by its name, `workflow`, `settings`, `connections`, a declared credential, `the declaration`, `the manifest`), and what. */
export type WorkflowProblem = { rule: number; where: string; what: string };

/** A problem as one sentence, for a checker's or provisioning's refusal. The rules are told in short in plugins/README.md; this module is the full account. */
export const problemText = (p: WorkflowProblem) => `${p.where}: ${p.what} (${p.rule ? `rule ${p.rule}` : "the file's shape"}: plugins/README.md, "A plugin's workflows")`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const object = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
const show = (v: unknown): string => { if (v === undefined) return "nothing"; try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
/** A length of time as rule 7 reads one: a positive, finite number, or undefined. */
const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/**
 * Whether `path` is a trigger's path under `plugin`'s name (rule 11): the
 * name, a `/`, then parts of lower-case letters, figures and hyphens joined
 * by `/`. The coordinator's dispatch reads a file's path by this too
 * (db/dispatch.ts), so it starts no trigger the rules would refuse.
 */
export const isTriggerPathOf = (plugin: string, path: unknown): path is string => typeof path === "string" && path.startsWith(`${plugin}/`) && /^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(path.slice(plugin.length + 1));

/** A workflow's own execution timeout in milliseconds (`settings.executionTimeout`, which n8n reads in seconds), where it is a positive number (rule 7). */
export const executionTimeoutMs = (workflow: unknown): number | undefined => {
  const s = positive(object(object(workflow).settings).executionTimeout);
  return s === undefined ? undefined : s * 1000;
};

/**
 * Each HTTP Request node's own timeout in milliseconds (`options.timeout`),
 * by the node's name; undefined where the node sets none that is a positive
 * number (rule 7). The longest is what the coordinator's dispatch holds a
 * run's place for once n8n's own answer is in (docs/brain-coordinator.md,
 * "Failure and limits").
 */
export function nodeTimeoutsMs(workflow: unknown): { name: string; ms: number | undefined }[] {
  const nodes = isObject(workflow) && Array.isArray(workflow.nodes) ? workflow.nodes : [];
  return nodes.filter((n): n is Record<string, unknown> => isObject(n) && n.type === HTTP_REQUEST)
    .map((n) => ({ name: typeof n.name === "string" ? n.name : "", ms: positive(object(object(n.parameters).options).timeout) }));
}
const strangers = (v: unknown, known: readonly string[]) => Object.keys(object(v)).filter((k) => !known.includes(k));

/** Every expression under a value: n8n evaluates a string parameter that begins with `=`, and no other. */
function expressions(v: unknown): string[] {
  if (typeof v === "string") return v.startsWith("=") ? [v] : [];
  if (Array.isArray(v)) return v.flatMap(expressions);
  return isObject(v) ? Object.values(v).flatMap(expressions) : [];
}

/**
 * Why a host is no outside host a credential may be pinned to, or undefined.
 * One name with a dot in it, ending in letters: a name without a dot is a
 * service of the stack (`ollama`, `jev`, `orchestration-runner`, the
 * coordinator, n8n itself, and `api`, the REST core, which a plugin reaches
 * with its `run` key alone, at the run listener), so no list of them can go
 * stale. No address in any spelling (a last label that
 * is not letters is one), no name of this machine or its networks (the model
 * servers' host alias ends `.internal`, and podman names a container
 * `<name>.dns.podman`), no list and no wildcard. A name a container network
 * gives under some other ending (`<service>.<network>`) is not told from an
 * outside one here: https and port 443 (rule 10) and review hold that. A
 * last label of one letter is refused with the addresses, and one spelled
 * `xn--…` is taken as a name's.
 */
export function outsideHostProblem(host: unknown): string | undefined {
  if (typeof host !== "string" || !host.trim()) return "is pinned to no host: n8n would send it wherever a node points";
  const h = host.trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) return `is pinned to ${show(host)}, which is not one outside host's name: a name with no dot is a service of the stack (\`ollama\`, \`jev\`, \`orchestration-runner\`, the coordinator, n8n; \`api\` is the REST core, which a plugin reaches with its \`run\` key alone, at the run listener), and a list, a wildcard, a port or a path pins nothing to one host`;
  const last = h.slice(h.lastIndexOf(".") + 1);
  if (!/^([a-z]{2,}|xn--[a-z0-9-]+)$/.test(last)) return `is pinned to ${show(host)}, whose last part is not a name's: an address, in any spelling, could be a host of the stack or the machine`;
  if (/^(localhost|local|internal|lan|home|localdomain|podman|docker|arpa)$/.test(last)) return `is pinned to ${show(host)}, a name of this machine or its networks (the model servers' host alias ends \`.internal\`, a container's own name \`.dns.podman\`), not an outside service`;
  return undefined;
}

/** The origin a URL names where it is literal: scheme, host and port all written before any expression, with a `/`, a `?`, a `#` or the URL's end after them and nothing in the authority but a host and a port. */
function literalOrigin(url: unknown): { scheme: string; host: string; port: string | undefined } | undefined {
  if (typeof url !== "string") return undefined;
  const m = /^(https?):\/\/([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?(?:[/?#]|$)/.exec(url.startsWith("=") ? url.slice(1) : url);
  return m ? { scheme: m[1], host: m[2].toLowerCase(), port: m[3] } : undefined;
}

/** The handle read from the trigger's body, and nothing else. */
const HANDLE_EXPRESSION = new RegExp(`^=\\{\\{\\s*\\$json\\.body\\.${HANDLE_FIELD}\\s*\\}\\}$`);

/** One token of an expression's code: a name, a quoted string, a number, or one mark of punctuation. */
type Token = { kind: "name" | "string" | "number" | "mark"; text: string };

/**
 * The tokens of one `{{ }}` part's code, or why it cannot be read. A quoted
 * string is one token, whatever it holds, and is refused where it does not
 * end or holds a line break with no backslash before it. What would need
 * more than a reading of tokens to tell code from text is refused: a
 * template literal (its `${}` holds code), a comment begun `//` or `/*`, the
 * marks `<!--` and `-->` (n8n read `<!--`, and `-->` at a line's start, as a
 * comment's start, run on 2.40.6, and a comment's text is code to this read:
 * a dot in it made the name after it a member's), and a pattern written
 * between slashes, which may hold a quote. U+2028 and U+2029 are refused
 * wherever they stand, a string included: each ends a line of code, and with
 * it a comment, inside what this read takes for one string. A `#` outside a
 * string is refused too: a text that begins `#!` is a comment line to some
 * parsers, though n8n 2.40.6's refuses it (run), and this read would take
 * that line for code. A `/` is taken as division only after a number, a
 * string, a name that is not an operator, `)` or `]`. The language reads a
 * pattern after some of those too, after a word such as `return` or `void`
 * and after the `)` of `if (…)`: each such word is on no list, so
 * codeProblem refuses it as a name. White space of any other kind is passed
 * over. Any other character outside a string that is not printable ASCII,
 * and any backslash there, is refused: a name can be spelled with a
 * backslash or with a letter that is not ASCII.
 */
function tokensOf(code: string): Token[] | string {
  for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 0x2028 || code.charCodeAt(i) === 0x2029) return "holds a line separator (U+2028 or U+2029), which ends a line of code wherever it stands, inside what this read takes for one string too";
  const out: Token[] = [];
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < code.length && code[j] !== c; j++) {
        if (code[j] === "\\") j++;
        else if (code[j] === "\n" || code[j] === "\r") return "holds a string that runs past the end of its line";
      }
      if (j >= code.length) return "holds a string that does not end (a }} inside a string ends the part there: write '}' + '}')";
      out.push({ kind: "string", text: code.slice(i, j + 1) });
      i = j + 1;
    } else if (/[0-9]/.test(c)) {
      // A number and whatever is written on to it: figures, a point, an exponent's or a base's letters, a member read straight off it. A name or a spread written straight on goes with it too (`1valueOf()`, `1.5...valueOf()`): the rules pass each, and n8n's parser alone refuses it (run on 2.40.6).
      let j = i + 1;
      while (j < code.length && /[A-Za-z0-9_.]/.test(code[j])) j++;
      out.push({ kind: "number", text: code.slice(i, j) });
      i = j;
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < code.length && /[A-Za-z0-9_$]/.test(code[j])) j++;
      out.push({ kind: "name", text: code.slice(i, j) });
      i = j;
    } else if (c === "`") return "holds a template literal, whose ${…} is code this read does not follow: join text with +";
    else if (c === "\\") return "holds a backslash outside a string, by which a name can be spelled";
    else if (c < " " || c > "~") return `holds ${show(c)} outside a string, a character these rules do not read there`;
    else if (c === "#") return "holds # outside a string, which begins a comment line to some parsers where a text begins #!: an expression has no use for it";
    else if (code.startsWith("<!--", i) || code.startsWith("-->", i)) return "holds <!-- or -->: n8n reads <!--, and --> at a line's start, as the start of a comment, and both are refused wherever they stand outside a string: put a space inside it";
    else if (c === "/") {
      if (code[i + 1] === "/" || code[i + 1] === "*") return "holds a comment";
      const before = out.at(-1);
      const divides = before !== undefined && (before.kind === "number" || before.kind === "string" || (before.kind === "name" && !OPERATOR_WORDS.includes(before.text)) || (before.kind === "mark" && (before.text === ")" || before.text === "]")));
      if (!divides) return "holds a pattern written between slashes, which this read cannot tell from code: write it new RegExp('…')";
      out.push({ kind: "mark", text: c });
      i++;
    } else {
      // Any other character is a mark of its own. A spread's three dots are one mark, so the name after them is not read as a name after a dot.
      const mark = code.startsWith("...", i) ? "..." : c;
      out.push({ kind: "mark", text: mark });
      i += mark.length;
    }
  }
  return out;
}

/**
 * What one `{{ }}` part's code may not hold, as the rule it breaks and why,
 * or undefined. n8n looks up every free name of an expression on its data
 * object, which answers to more than the `$` names: a bare `valueOf()` hands
 * back the whole object, and with it every node's data (run on 2.40.6). So
 * every name is read, not only those that begin with `$`. A name after a dot
 * reaches only what stands before the dot, and an object's key (a name
 * between `{` or `,` and `:`) is no read at all; any other name is free, and
 * is one of EXPRESSION_NAMES, EXPRESSION_WORDS, EXPRESSION_GLOBALS or
 * EXPRESSION_PARAMETERS, or the `$` of `$('A node's name')` with a plain
 * quoted name (not empty, no backslash) that is not the trigger's. A free
 * name of NAME_WHY is refused under its own rule; any other off the lists,
 * and code tokensOf cannot read, under rule 4.
 */
function codeProblem(code: string, trigger: string | undefined): [number, string] | undefined {
  const read = tokensOf(code);
  if (typeof read === "string") return [4, read];
  const mark = (t: Token | undefined, text: string) => t !== undefined && t.kind === "mark" && t.text === text;
  for (const [i, t] of read.entries()) {
    if (t.kind !== "name") continue;
    const before = read[i - 1], after = read[i + 1];
    if (mark(before, ".")) continue;
    if ((mark(before, "{") || mark(before, ",")) && mark(after, ":")) continue;
    if (t.text === "$") {
      const name = read[i + 2];
      if (!mark(after, "(") || name === undefined || name.kind !== "string" || !mark(read[i + 3], ")") || name.text.includes("\\") || name.text.length < 3) return [4, "holds a `$` that does not name a node as $('Its name'), with a plain quoted name and nothing else between the brackets"];
      if (trigger !== undefined && name.text.slice(1, -1) === trigger) return [4, `names the trigger's node (${show(trigger)})`];
      continue;
    }
    if (EXPRESSION_NAMES.includes(t.text) || EXPRESSION_WORDS.includes(t.text) || EXPRESSION_GLOBALS.includes(t.text) || EXPRESSION_PARAMETERS.includes(t.text)) continue;
    if (Object.hasOwn(NAME_WHY, t.text)) return [NAME_WHY[t.text][0], `uses ${t.text}, ${NAME_WHY[t.text][1]}`];
    return [4, `uses the name ${t.text}, which is not one an expression may use: a name that stands neither after a dot nor as an object's key is on a list (plugins/README.md, "Names in an expression" and the two rows after it), and an arrow function's parameter is one of ${EXPRESSION_PARAMETERS.join(", ")}`];
  }
  return undefined;
}

/**
 * What one expression of a node after the fetch may not hold: its text is
 * literal but for its `{{ }}` parts, and each part's code is read by
 * codeProblem. A part runs from `{{` to the first `}}` after it; a `{{` or a
 * `}}` left over outside the parts is refused, since n8n might end a part
 * elsewhere than this read does, and so is a backslash before a part's `{{`:
 * to n8n that `{{` is text, and its part begins at the next one, which may
 * stand inside what this read took for a string (run on 2.40.6). A backslash
 * before `}}` needs no rule: this read ends the part there, on a backslash
 * outside a string or inside one that does not end, and refuses either.
 * Rule 4 is still the record's best effort: this reads names, and n8n's own
 * sandbox is what holds code that reaches for more by other means. One
 * problem is told of an expression, the first found: a part's before a
 * leftover's.
 */
function expressionProblem(expression: string, trigger: string | undefined): [number, string] | undefined {
  const text = expression.slice(1);
  const outside: string[] = [];
  let from = 0;
  for (const m of text.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const at = m.index ?? 0;
    if (text[at - 1] === "\\") return [4, "holds a backslash before {{, which n8n reads as text and not as a part's start, so its parts are not the ones this read finds"];
    outside.push(text.slice(from, at));
    from = at + m[0].length;
    const why = codeProblem(m[1], trigger);
    if (why) return why;
  }
  outside.push(text.slice(from));
  if (outside.some((t) => t.includes("{{") || t.includes("}}"))) return [4, "holds {{ or }} outside a {{ … }} part, so where its code ends cannot be read: in JSON text, put a space between two closing braces"];
  return undefined;
}

/**
 * A workflow's problems under the rules, each with its rule's number. None
 * means it keeps every rule. `workflow` is the file's parsed JSON, read as
 * unknown: what the rules cannot be read from is a problem, never a pass.
 */
export function workflowProblems(workflow: unknown, facts: WorkflowFacts): WorkflowProblem[] {
  const out: WorkflowProblem[] = [];
  const say = (rule: number, where: string, what: string) => { out.push({ rule, where, what }); };
  const said: unknown = facts;
  if (!isObject(said) || typeof said.plugin !== "string" || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(said.plugin)) return [{ rule: 0, where: "the manifest", what: `names the plugin ${show(isObject(said) ? said.plugin : said)}, which is no plugin's name: lower-case words and figures joined by hyphens, a letter first` }];
  if (!isObject(workflow)) return [{ rule: 0, where: "workflow", what: "is not a JSON object" }];

  // The file's shape. Provisioning loads a workflow's name, nodes, connections and settings, nothing else.
  for (const k of strangers(workflow, FILE_KEYS)) say(0, "workflow", `holds ${show(k)}: a plugin's workflow file is its name, nodes, connections and settings alone (an export from the editor also carries pinned data, which is content, and static data)`);
  const under = `${facts.plugin}: `;
  if (typeof workflow.name !== "string" || !workflow.name.startsWith(under) || !workflow.name.slice(under.length).trim()) say(0, "workflow", `its name is ${show(workflow.name)}, not ${show(`${under}…`)}: provisioning replaces a workflow by its name, so a plugin's workflows are named under its own`);
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : undefined;
  if (!nodes || !nodes.every((n) => isObject(n) && typeof n.name === "string" && n.name !== "" && typeof n.type === "string")) {
    say(0, "workflow", "its nodes are not a list of objects, each with a name and a type");
    return out;
  }
  const list = nodes as Record<string, unknown>[];
  const nameOf = (n: Record<string, unknown>) => n.name as string;
  const at = (name: string) => `node ${show(name)}`;
  const names = new Set(list.map(nameOf));
  if (names.size !== list.length) say(0, "workflow", "two nodes share a name: connections and expressions name a node by it");
  // Connections: each from a node, on its `main` outputs alone, to nodes that exist.
  const targets = new Map<string, string[]>();
  let connectionsRead = isObject(workflow.connections);
  if (!connectionsRead) say(0, "workflow", "has no connections");
  for (const [from, outputs] of Object.entries(object(workflow.connections))) {
    if (!names.has(from)) { say(0, "connections", `name ${show(from)}, which is no node`); connectionsRead = false; continue; }
    const main = object(outputs).main;
    if (!isObject(outputs) || strangers(outputs, ["main"]).length > 0 || !Array.isArray(main)) { say(0, "connections", `give ${at(from)} outputs that are not \`main\` alone`); connectionsRead = false; continue; }
    const to: string[] = [];
    for (const branch of main) {
      if (branch !== null && !Array.isArray(branch)) { say(0, "connections", `give ${at(from)} an output that is no list of connections`); connectionsRead = false; continue; }
      for (const c of branch ?? []) {
        if (isObject(c) && typeof c.node === "string" && names.has(c.node) && (c.type === undefined || c.type === "main")) to.push(c.node);
        else { say(0, "connections", `connect ${at(from)} to ${show(isObject(c) ? c.node : c)}, which is no node's \`main\` input`); connectionsRead = false; }
      }
    }
    targets.set(from, to);
  }

  // Rule 1, and the execution timeout of rule 7: the workflow's own settings.
  const settings = object(workflow.settings);
  const saving: [string, unknown, string][] = [
    ["saveDataSuccessExecution", "none", "successful runs"], ["saveDataErrorExecution", "none", "failed runs"],
    ["saveManualExecutions", false, "runs started by hand"], ["saveExecutionProgress", false, "progress, which puts what each node fetched in n8n's store"],
  ];
  for (const [key, off, of] of saving) {
    if (settings[key] !== off) say(1, "settings", `${key} is ${show(settings[key])}, not ${show(off)}: saving is off for ${of} (left out, n8n's own default applies)`);
  }
  for (const k of strangers(settings, SETTING_KEYS)) {
    if (k === "errorWorkflow") say(1, "settings", "names an error workflow, which is handed a failed run's details: a failure is read from the run's row in the brain");
    else say(0, "settings", `hold ${show(k)}, a setting these rules do not read: a workflow's settings are ${SETTING_KEYS.join(", ")}`);
  }
  if (facts.deadlineMs !== undefined && !(Number.isFinite(facts.deadlineMs) && facts.deadlineMs > 0)) say(7, "the declaration", `gives a deadline of ${show(facts.deadlineMs)} ms, which is no length of time`);
  const executionMs = executionTimeoutMs(workflow);
  if (executionMs === undefined) say(7, "settings", `executionTimeout is ${show(settings.executionTimeout)}, not a positive number of seconds: the workflow sets its own execution timeout`);
  else if (facts.deadlineMs !== undefined && executionMs > facts.deadlineMs) say(7, "settings", `executionTimeout is ${settings.executionTimeout} s, past the declaration's deadline of ${facts.deadlineMs / 1000} s`);

  // Rule 8, the manifest's side: each declared credential pinned to one outside host, under a name of its own.
  const declared = new Map<string, string | undefined>();
  const declarations: unknown = facts.credentials;
  if (!Array.isArray(declarations) || !declarations.every((c) => isObject(c) && typeof c.id === "string" && c.id !== "")) say(8, "the manifest", "declares credentials that are not a list, each with an id");
  for (const c of (Array.isArray(declarations) ? declarations : []).filter((c): c is { id: string; host: string } => isObject(c) && typeof c.id === "string" && c.id !== "")) {
    // OB1's own credentials are all named ob1…: the trigger key's, a run key's, and each of the profile's templates'.
    const reserved = c.id.trim().toLowerCase().startsWith("ob1");
    if (reserved) say(8, `credential ${c.id}`, "is declared under an id that begins ob1, which is how OB1's own credentials are named (the trigger key's, a run key's, a template's)");
    if (declared.has(c.id)) say(8, `credential ${c.id}`, "is declared twice");
    const pin = outsideHostProblem(c.host);
    if (pin) say(8, `credential ${c.id}`, pin);
    // A credential refused for its id or its host is named once, there: its nodes' hosts are not then compared with it. One declared twice is held to the later declaration.
    declared.set(c.id, reserved || pin ? undefined : String(c.host).trim().toLowerCase());
  }
  const ownRun = runCredentialId(facts.plugin);

  // Rule 11: one trigger, the Webhook, with header auth and the last node's answer.
  const triggers = list.filter((n) => n.type === WEBHOOK);
  if (triggers.length !== 1) say(11, "workflow", `has ${triggers.length} Webhook triggers, not one: the coordinator starts a run at the workflow's one trigger`);
  for (const each of triggers) {
    const where = at(nameOf(each));
    const p = object(each.parameters);
    for (const k of strangers(p, TRIGGER_KEYS)) say(11, where, `sets ${show(k)}: the trigger's settings are ${TRIGGER_KEYS.join(", ")}, and these rules read no other`);
    if (p.httpMethod !== "POST") say(11, where, `takes ${show(p.httpMethod)}, not a POST`);
    if (p.authentication !== "headerAuth") say(11, where, `its authentication is ${show(p.authentication)}, not headerAuth: the trigger checks the trigger key in a header`);
    if (p.responseMode !== "lastNode") say(11, where, `its responseMode is ${show(p.responseMode)}, not lastNode: the answer is the last node's`);
    if (p.responseData !== undefined && p.responseData !== "firstEntryJson" && p.responseData !== "allEntries") say(11, where, `answers with ${show(p.responseData)}: the answer is the last node's output, as JSON`);
    const prefix = `${facts.plugin}/`;
    if (!isTriggerPathOf(facts.plugin, p.path)) say(11, where, `its path is ${show(p.path)}, not ${show(prefix)} and then parts of lower-case letters, figures and hyphens, joined by \`/\`: a plugin's triggers are under its own name, so none takes another's`);
    else if (facts.workflow !== undefined && p.path !== `${prefix}${facts.workflow}`) say(11, where, `its path is ${show(p.path)}, not ${show(`${prefix}${facts.workflow}`)}: the coordinator starts a workflow at its plugin's name and its own`);
    if (p.options !== undefined && (!isObject(p.options) || Object.keys(p.options).length > 0)) say(11, where, `sets trigger options (${Object.keys(object(p.options)).join(", ") || show(p.options)}): the trigger takes the handle as JSON and answers the last node's output, with nothing else set`);
    const creds = Object.keys(object(each.credentials));
    if (creds.length !== 1 || creds[0] !== KEY_CREDENTIAL_TYPE) say(11, where, `does not carry one ${KEY_CREDENTIAL_TYPE} credential, the trigger key's`);
  }
  const trigger = triggers.length === 1 ? triggers[0] : undefined;
  const triggerName = trigger ? nameOf(trigger) : undefined;

  // Rule 3: the trigger's one connection is to the fetch, and nothing connects into the trigger. Read only where the connections could be: what they hold wrongly is said above.
  const after = triggerName !== undefined ? targets.get(triggerName) ?? [] : [];
  let fetchName: string | undefined;
  if (triggerName !== undefined && connectionsRead) {
    if (after.length !== 1) say(3, at(triggerName), `connects to ${after.length} nodes, not one: the node after the trigger is the fetch of the run's input`);
    else fetchName = after[0];
    for (const [from, to] of targets) if (to.includes(triggerName)) say(3, at(from), "connects into the trigger");
  }

  for (const node of list) {
    const name = nameOf(node);
    const where = at(name);
    const type = node.type as string;
    const p = object(node.parameters);
    const isFetch = name === fetchName;
    const isTrigger = type === WEBHOOK;

    for (const k of strangers(node, NODE_KEYS)) say(0, where, `holds ${show(k)}, a node setting these rules do not read`);
    // Rule 9: the types barred by name, the allowlist, and the versions the two read nodes were read on.
    const barred = BARRED.find(([re]) => re.test(type))?.[1];
    if (barred !== undefined) say(9, where, `is a ${type} node, which is barred: ${barred}`);
    else if (!NODE_ALLOWLIST.has(type)) say(9, where, `is a ${type} node, which is not on the allowlist (deploy/orchestration/workflow-rules.ts, NODE_ALLOWLIST)`);
    else if (READ_VERSIONS[type] !== undefined && node.typeVersion !== READ_VERSIONS[type]) say(9, where, `is a ${type} node at version ${show(node.typeVersion)}, not ${READ_VERSIONS[type]}: the rules read this node's settings as that version spells them`);
    if (node.disabled !== undefined && node.disabled !== false) say(0, where, "is disabled: n8n skips a disabled node and passes its input on, so what it would have fetched, refused or shaped is not");

    // Rule 5.
    if (node.onError !== undefined && node.onError !== "stopWorkflow") say(5, where, `its onError is ${show(node.onError)}: a node that fails ends the workflow, and none passes its error on as data`);
    if (node.continueOnFail !== undefined && node.continueOnFail !== false) say(5, where, "sets continueOnFail, the older spelling of an onError that continues");
    // Rule 6.
    if (node.retryOnFail !== undefined && node.retryOnFail !== false) {
      if (isFetch) say(6, where, "retries: a retry of the fetch would find its handle spent");
      else if (facts.idempotent !== true) say(6, where, "retries, and its declaration is not idempotent: a node's own retry would repeat a call outside the run's retry rule");
    }

    // Rule 8: which credential a node may carry.
    if (node.credentials !== undefined && !isObject(node.credentials)) say(0, where, "its credentials are not an object of credentials by type");
    const creds = Object.entries(object(node.credentials)).map(([kind, ref]) => ({ kind, id: object(ref).id }));
    if (creds.length > 0 && !isTrigger && type !== HTTP_REQUEST) say(8, where, "carries a credential: only the Webhook trigger and HTTP Request nodes do");
    for (const { kind, id } of creds) {
      if (typeof id !== "string") { say(8, where, `names a credential with no id (${show(id)})`); continue; }
      if (isTrigger) { if (id !== TRIGGER_CREDENTIAL_ID) say(8, where, `carries the credential whose id is ${show(id)}, not the trigger key's (id ${show(TRIGGER_CREDENTIAL_ID)}; its name is free)`); continue; }
      if (id === TRIGGER_CREDENTIAL_ID) say(8, where, "carries the trigger key's credential, which is the Webhook trigger's alone");
      else if (id.startsWith(RUN_CREDENTIAL_PREFIX)) {
        if (id !== ownRun) say(8, where, `carries ${show(id)}, another plugin's run key: a workflow holds its own plugin's (${show(ownRun)}) alone`);
        else if (kind !== KEY_CREDENTIAL_TYPE) say(8, where, `carries the run key as a ${kind} credential, not ${KEY_CREDENTIAL_TYPE}: the REST core takes the key in a header`);
      } else if (!declared.has(id)) say(8, where, `carries the credential whose id is ${show(id)}, which is neither its own plugin's run key's (id ${show(ownRun)}) nor one the manifest declares for the plugin`);
    }

    // Rule 4, with rules 1 and 8 where a name is theirs: what an expression may use, in every node but two. The trigger holds none, its parameters being held to written values (rule 11), and the fetch's own expression is read with the fetch, below.
    if (!isTrigger && !isFetch) {
      for (const e of expressions(node.parameters)) {
        const why = expressionProblem(e, triggerName);
        if (why) say(why[0], where, `an expression ${why[1]}${why[0] === 4 ? ": nothing is read from the trigger's request but the handle, and the fetch reads that" : ""}`);
      }
    }

    if (type !== HTTP_REQUEST) {
      if (isFetch) {
        say(3, where, `follows the trigger and is a ${type} node: the node after the trigger is the fetch of the run's input, an HTTP Request node`);
        if (expressions(node.parameters).length > 0) say(4, where, "follows the trigger and holds an expression, which may read the request it is handed");
      }
      continue;
    }
    const options = object(p.options);
    const response = object(object(options.response).response);

    // Rule 10: credentialed, a literal host, the brain with the run credential alone, and no setting that sends a request or its credential elsewhere.
    for (const k of strangers(p, HTTP_KEYS)) say(10, where, `sets ${show(k)}, an HTTP Request setting these rules do not read: they are ${HTTP_KEYS.join(", ")}`);
    for (const k of strangers(options, HTTP_OPTION_KEYS)) say(10, where, `sets the option ${show(k)}${Object.hasOwn(HTTP_OPTION_WHY, k) ? `, which is left out whatever its value: ${HTTP_OPTION_WHY[k]}` : `, which these rules do not read: an HTTP Request node's options are ${HTTP_OPTION_KEYS.join(", ")}`}`);
    if (options.sendCredentialsOnCrossOriginRedirect !== false) say(10, where, `its option sendCredentialsOnCrossOriginRedirect is ${show(options.sendCredentialsOnCrossOriginRedirect)}, not false: at this node's version n8n sends a credential with a redirect to another origin unless the option says false`);
    for (const k of [...strangers(options.response, ["response"]), ...strangers(response, HTTP_RESPONSE_KEYS)]) say(10, where, `sets the response option ${show(k)}, which these rules do not read`);
    const auth = p.authentication;
    const field = auth === "genericCredentialType" ? p.genericAuthType : auth === "predefinedCredentialType" ? p.nodeCredentialType : undefined;
    const written = typeof field === "string" && field !== "" && !field.startsWith("=");
    const credential = written && creds.length === 1 && typeof creds[0].id === "string" && creds[0].kind === field ? creds[0].id : undefined;
    if (field === undefined && (auth === "genericCredentialType" || auth === "predefinedCredentialType")) say(10, where, `is not credentialed: its authentication is ${auth} and it names no credential type (${auth === "genericCredentialType" ? "genericAuthType" : "nodeCredentialType"})`);
    else if (field === undefined) say(10, where, `is not credentialed: its authentication is ${show(auth)}, not genericCredentialType or predefinedCredentialType`);
    else if (!written) say(10, where, `names its credential's type as ${show(field)}, not a written name`);
    else if (auth === "genericCredentialType" && !GENERIC_AUTH_TYPES.includes(field as string)) say(10, where, `names the generic credential type ${show(field)}, which the HTTP Request node does not know (${GENERIC_AUTH_TYPES.join(", ")}): n8n would send the request with no credential`);
    else if (creds.length !== 1) say(10, where, `carries ${creds.length} credentials, not the one its authentication names (${show(field)})`);
    else if (creds[0].kind !== field) say(10, where, `carries a ${creds[0].kind} credential, and its authentication names ${show(field)}: n8n would send none`);
    const origin = literalOrigin(p.url);
    if (!origin) say(10, where, `its URL is ${show(p.url)}: the scheme, host and port are written out before any expression, so no expression chooses where a credential goes`);
    const toBrain = origin?.host === BRAIN_HOST;
    const brainOrigin = origin !== undefined && `${origin.scheme}://${origin.host}:${origin.port}` === BRAIN_ORIGIN;
    const withRun = credential !== undefined && credential.startsWith(RUN_CREDENTIAL_PREFIX);
    if (origin && credential !== undefined) {
      const to = `${origin.scheme}://${origin.host}${origin.port ? `:${origin.port}` : ""}`;
      if (withRun && !brainOrigin) say(10, where, `sends the run credential to ${to}: it goes to ${BRAIN_ORIGIN} alone`);
      else if (toBrain && !withRun) say(10, where, `calls the brain with credential ${show(credential)}: every brain call is made with the plugin's run credential`);
      else if (!withRun) {
        const pinned = declared.get(credential);
        if (pinned !== undefined && (origin.scheme !== "https" || origin.host !== pinned || (origin.port !== undefined && origin.port !== "443"))) say(10, where, `sends credential ${show(credential)} to ${to}: it is pinned to https://${pinned}`);
      }
    }

    // Rule 5, in the HTTP Request node's own spelling: with neverError a refused call is passed on as data.
    if (response.neverError !== undefined && response.neverError !== false) say(5, where, "sets neverError, which passes a refused call on as data: a node that fails ends the workflow");

    // Rule 2.
    const format = response.responseFormat;
    if (format !== "json" && format !== "text") say(2, where, `reads its response as ${format === undefined ? "n8n decides (no options.response.response.responseFormat)" : show(format)}: it says json or text, since a response left to n8n, or read as a file, can be written to disk`);

    // Rule 7.
    const timeout = options.timeout;
    if (positive(timeout) === undefined) say(7, where, `its timeout (options.timeout) is ${show(timeout)}, not a positive number of milliseconds: n8n's execution timeout does not stop a node mid-request, so each node bounds its own wait for an answer`);
    else if (executionMs !== undefined && (timeout as number) > executionMs) say(7, where, `its timeout is ${timeout} ms, past the execution timeout of ${executionMs} ms`);

    // Rules 3 and 4: the fetch itself. The handle travels in its body and nowhere else, and it reads nothing more of the request it is handed.
    if (isFetch) {
      if (p.method !== "POST") say(3, where, `is a ${show(p.method)}, not a POST: the handle travels in the fetch's body`);
      if (p.url !== `${BRAIN_ORIGIN}${RUN_INPUT_PATH}`) say(3, where, `its URL is ${show(p.url)}, not ${BRAIN_ORIGIN}${RUN_INPUT_PATH}: the node after the trigger is the fetch of the run's input`);
      if (credential !== ownRun) say(3, where, `does not carry its plugin's run credential (${show(ownRun)})`);
      const body = object(p.bodyParameters).parameters;
      const one = Array.isArray(body) && body.length === 1 && isObject(body[0]) ? body[0] : undefined;
      const jsonBody = p.sendBody === true && (p.contentType === undefined || p.contentType === "json") && (p.specifyBody === undefined || p.specifyBody === "keypair");
      const handleInBody = jsonBody && one !== undefined && one.name === HANDLE_FIELD && typeof one.value === "string" && HANDLE_EXPRESSION.test(one.value);
      if (!handleInBody) say(3, where, `its body is not the handle alone, written as fields: sendBody true, contentType json and specifyBody keypair (or both left out), and bodyParameters.parameters holding the one field { name: ${show(HANDLE_FIELD)}, value: "={{ $json.body.${HANDLE_FIELD} }}" }`);
      const { bodyParameters, ...outsideBody } = p;
      const more = [...expressions(outsideBody), ...expressions(bodyParameters).filter((e) => !HANDLE_EXPRESSION.test(e))];
      if (more.length > 0) say(4, where, `holds the expression ${show(more[0])}: the fetch's one expression is its body's handle, so the handle travels nowhere else and nothing more is read of the request it is handed`);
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

/**
 * What is wrong with a plugin's workflow file read under its declaration
 * (SMD-5503), for check 31 and provisioning alike. `d` is undefined for a file
 * with no sound declaration, which is refused elsewhere: its nodes' retries
 * are then not judged, since whether they may is what the declaration says.
 */
export function pluginFileProblems(text: string, plugin: string, workflow: string, d: Declared | undefined, defaultDeadlineS: number, credentials: WorkflowFacts["credentials"] = []): WorkflowProblem[] {
  const facts = d ? factsOf(plugin, workflow, d, defaultDeadlineS) : { ...leastFacts(plugin), idempotent: true };
  return workflowFileProblems(text, { ...facts, credentials });
}

/** The path a workflow's first Webhook node gives, where it is a string. */
export function triggerPath(workflow: unknown): string | undefined {
  const nodes = isObject(workflow) && Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const path = object(object(nodes.find((n) => isObject(n) && n.type === WEBHOOK)).parameters).path;
  return typeof path === "string" ? path : undefined;
}

/**
 * What a set of workflows breaks together: two that take one trigger path,
 * or one name. n8n serves a path from one workflow, and provisioning
 * replaces a workflow by its name, so the second would take the first's
 * place. Each problem names the later file and the one that came first. The
 * set is every workflow file of the tree for check 31; for provisioning it
 * is every one it loads.
 */
export function workflowSetProblems(files: readonly { file: string; workflow: unknown }[]): (WorkflowProblem & { file: string })[] {
  const out: (WorkflowProblem & { file: string })[] = [];
  const paths = new Map<string, string>();
  const names = new Map<string, string>();
  for (const { file, workflow } of files) {
    const path = triggerPath(workflow);
    const name = isObject(workflow) && typeof workflow.name === "string" ? workflow.name : undefined;
    if (path !== undefined) { const first = paths.get(path); if (first !== undefined) out.push({ file, rule: 0, where: "workflow", what: `its trigger's path (${path}) is ${first}'s too: n8n serves a path from one workflow` }); else paths.set(path, file); }
    if (name !== undefined) { const first = names.get(name); if (first !== undefined) out.push({ file, rule: 0, where: "workflow", what: `its name (${name}) is ${first}'s too: provisioning replaces a workflow by its name, so one would take the other's place` }); else names.set(name, file); }
  }
  return out;
}

/**
 * The lists plugins/README.md's table tells, under the words it gives each.
 * Check 31 holds that table to these, entry for entry, so a key, a node or a
 * name joins one only with the page that tells authors of it. The lists the
 * page tells in its sentences (the refused host endings, the two read
 * versions, a trigger's answers) are not among them.
 */
export const LISTED: Readonly<Record<string, readonly string[]>> = {
  "The file": FILE_KEYS,
  "Its settings": SETTING_KEYS,
  "A node": NODE_KEYS,
  "The trigger's parameters": TRIGGER_KEYS,
  "An HTTP Request node's parameters": HTTP_KEYS,
  "Its options": HTTP_OPTION_KEYS,
  "Its response options": HTTP_RESPONSE_KEYS,
  "Its generic credential types": GENERIC_AUTH_TYPES,
  "Node types": [...NODE_ALLOWLIST],
  "Names in an expression": EXPRESSION_NAMES,
  "Words and globals in an expression": [...EXPRESSION_WORDS, ...EXPRESSION_GLOBALS],
  "An arrow function's parameters": EXPRESSION_PARAMETERS,
};

// ── The planted cases ────────────────────────────────────────────────────────
//
// One workflow that keeps every rule, and a list of changes to it, each of
// which breaks the rules it names and no other. Check 31's self-check runs
// them, and provisioning's runs those it can state through a plugin's
// files and its credentials' pins: a report these cases need, once it stops
// being made, fails there and not in a review.

/** The facts the planted cases are read under: the example plugin, a declaration that is not idempotent with a 30 s deadline, and one outside credential. */
export const PLANTED_FACTS: WorkflowFacts = { plugin: "example", idempotent: false, deadlineMs: 30_000, credentials: [{ id: "exampleVendorKey", host: "api.vendor.example" }] };

const FETCH = "Fetch the input";
const VENDOR = "Ask the vendor";
const BRAIN = "List one thought";
const ANSWER = "Answer";

/**
 * A workflow that keeps every rule: the trigger, the fetch, a call to an
 * outside service, a brain call and the answer. With `vendor` null it makes
 * no outside call, and so keeps the rules under `leastFacts` too. The field
 * read for `x-brain-run` is the one the fetch answers with, `run` (SMD-5501).
 */
export function keepsEveryRule(plugin = PLANTED_FACTS.plugin, vendor: { id: string; host: string } | null = PLANTED_FACTS.credentials[0]): any {
  const run = () => ({ [KEY_CREDENTIAL_TYPE]: { id: runCredentialId(plugin), name: `OB1 run — ${plugin}` } });
  const options = () => ({ timeout: 5000, sendCredentialsOnCrossOriginRedirect: false, response: { response: { responseFormat: "json" } } });
  const link = (to: string) => ({ main: [[{ node: to, type: "main", index: 0 }]] });
  const ask = vendor && {
    id: "5b0e5502-0003-4e4c-8f20-000000000003", name: VENDOR, type: HTTP_REQUEST, typeVersion: 4.2, position: [440, 0],
    parameters: { method: "GET", url: `https://${vendor.host}/v1/status`, authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth", options: options() },
    credentials: { httpHeaderAuth: { id: vendor.id, name: "Example vendor" } },
  };
  return {
    name: `${plugin}: one thought`,
    settings: { executionOrder: "v1", saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, saveExecutionProgress: false, executionTimeout: 20 },
    nodes: [
      {
        id: "5b0e5502-0001-4e4c-8f20-000000000001", name: "Run", type: WEBHOOK, typeVersion: 2, position: [0, 0], webhookId: "5b0e5502-0009-4e4c-8f20-000000000009",
        parameters: { httpMethod: "POST", path: `${plugin}/one-thought`, authentication: "headerAuth", responseMode: "lastNode", options: {} },
        credentials: { [KEY_CREDENTIAL_TYPE]: { id: TRIGGER_CREDENTIAL_ID, name: "OB1 run trigger" } },
      },
      {
        id: "5b0e5502-0002-4e4c-8f20-000000000002", name: FETCH, type: HTTP_REQUEST, typeVersion: 4.2, position: [220, 0],
        parameters: {
          method: "POST", url: `${BRAIN_ORIGIN}${RUN_INPUT_PATH}`, authentication: "genericCredentialType", genericAuthType: KEY_CREDENTIAL_TYPE,
          sendBody: true, contentType: "json", specifyBody: "keypair", bodyParameters: { parameters: [{ name: HANDLE_FIELD, value: `={{ $json.body.${HANDLE_FIELD} }}` }] }, options: options(),
        },
        credentials: run(),
      },
      ...(ask ? [ask] : []),
      {
        id: "5b0e5502-0004-4e4c-8f20-000000000004", name: BRAIN, type: HTTP_REQUEST, typeVersion: 4.2, position: [660, 0],
        parameters: {
          method: "GET", url: `${BRAIN_ORIGIN}/v1/thoughts?limit=1`, authentication: "genericCredentialType", genericAuthType: KEY_CREDENTIAL_TYPE,
          sendHeaders: true, headerParameters: { parameters: [{ name: "x-brain-run", value: `={{ $('${FETCH}').item.json.run }}` }] }, options: options(),
        },
        credentials: run(),
      },
      {
        id: "5b0e5502-0005-4e4c-8f20-000000000005", name: ANSWER, type: "n8n-nodes-base.set", typeVersion: 3.4, position: [880, 0],
        parameters: { assignments: { assignments: [{ id: "5b0e5502-0006-4e4c-8f20-000000000006", name: "count", value: "={{ $json.total }}", type: "number" }] }, options: {} },
      },
    ],
    connections: { Run: link(FETCH), [FETCH]: link(ask ? VENDOR : BRAIN), ...(ask ? { [VENDOR]: link(BRAIN) } : {}), [BRAIN]: link(ANSWER) },
  };
}

/**
 * A planted case: what it is, the rules it breaks (none: it must pass), the
 * change it makes to the workflow (in place, or a value handed back to stand
 * for it), and the facts it changes. It must draw one problem for each rule
 * it names, or `count` of them, and where it gives `says`, one of them must
 * hold those words: a case caught by another check than its own, or by more
 * or fewer than it counts, then fails.
 */
export type Planted = { name: string; rules: number[]; plant?: (w: any) => unknown; facts?: Partial<WorkflowFacts>; count?: number; says?: string };

const node = (w: any, name: string) => w.nodes.find((n: any) => n.name === name);
const add = (w: any, type: string, extra: Record<string, unknown> = {}) => { w.nodes.push({ id: "5b0e5502-0007-4e4c-8f20-000000000007", name: "Planted", type, typeVersion: 1, position: [1100, 0], parameters: {}, ...extra }); };
const response = (w: any, name: string) => node(w, name).parameters.options.response.response;
const answer = (w: any) => node(w, ANSWER).parameters.assignments.assignments[0];
const vendorAt = (host: string): Partial<WorkflowFacts> => ({ credentials: [{ id: "exampleVendorKey", host }] });
/** Characters the cases plant, made by number: the separators and the control character so this file holds none of them, the backslash so a case reads the same through two layers of quoting. */
const BACKSLASH = String.fromCharCode(92), LINE_SEPARATOR = String.fromCharCode(0x2028), PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029), CONTROL_CHARACTER = String.fromCharCode(1);
const handle = `={{ $json.body.${HANDLE_FIELD} }}`;

export const PLANTED: Planted[] = [
  // What must pass.
  { name: "the workflow that keeps every rule", rules: [] },
  { name: "it, with no deadline declared yet", rules: [], facts: { deadlineMs: undefined } },
  { name: "a retry on a brain call of an idempotent declaration", rules: [], plant: (w) => { node(w, BRAIN).retryOnFail = true; }, facts: { idempotent: true } },
  { name: "a response read as text", rules: [], plant: (w) => { response(w, VENDOR).responseFormat = "text"; } },
  { name: "an expression in a brain call's path, after a literal host", rules: [], plant: (w) => { node(w, BRAIN).parameters.url = `=${BRAIN_ORIGIN}/v1/thoughts/{{ $json.id }}`; } },
  { name: "the fetch's node named in double quotes", rules: [], plant: (w) => { node(w, BRAIN).parameters.headerParameters.parameters[0].value = `={{ $("${FETCH}").item.json.run }}`; } },
  { name: "the vendor's port written out as 443", rules: [], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example:443/v1/status"; } },
  { name: "the vendor's host with nothing after it", rules: [], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example"; } },
  { name: "the vendor's host in capitals in the node", rules: [], plant: (w) => { node(w, VENDOR).parameters.url = "https://API.Vendor.Example/v1/status"; } },
  { name: "the vendor's host in capitals in the declaration", rules: [], facts: vendorAt("API.Vendor.Example") },
  { name: "the vendor's credential of a type n8n ships", rules: [], plant: (w) => { const n = node(w, VENDOR); n.parameters.authentication = "predefinedCredentialType"; delete n.parameters.genericAuthType; n.parameters.nodeCredentialType = "exampleVendorApi"; n.credentials = { exampleVendorApi: { id: "exampleVendorKey", name: "Example vendor" } }; } },
  ...["httpBasicAuth", "httpBearerAuth", "httpDigestAuth", "httpQueryAuth", "httpCustomAuth", "httpTemplatedCustomAuth", "oAuth1Api", "oAuth2Api"].map((kind): Planted => ({ name: `the vendor's credential as the generic type ${kind}`, rules: [], plant: (w) => { const n = node(w, VENDOR); n.parameters.genericAuthType = kind; n.credentials = { [kind]: { id: "exampleVendorKey", name: "Example vendor" } }; } })),
  { name: "a trigger that answers every item, at a path of two parts", rules: [], plant: (w) => { const p = node(w, "Run").parameters; p.responseData = "allEntries"; p.path = "example/thoughts/one"; } },
  { name: "a trigger that says firstEntryJson, n8n's own default", rules: [], plant: (w) => { node(w, "Run").parameters.responseData = "firstEntryJson"; } },
  { name: "redirects turned off, and the status asked for", rules: [], plant: (w) => { const o = node(w, VENDOR).parameters.options; o.redirect = { redirect: { followRedirects: false } }; o.response.response.fullResponse = true; } },
  { name: "an output with nothing connected (null)", rules: [], plant: (w) => { w.connections[BRAIN].main.push(null); } },
  { name: "what n8n reads as the default, left out: the trigger's options, the fetch's body type, a connection's type", rules: [], plant: (w) => { delete node(w, "Run").parameters.options; const p = node(w, FETCH).parameters; delete p.contentType; delete p.specifyBody; delete w.connections[BRAIN].main[0][0].type; } },
  { name: "each off switch written out as off", rules: [], plant: (w) => { const n = node(w, BRAIN); n.disabled = false; n.continueOnFail = false; n.retryOnFail = false; n.onError = "stopWorkflow"; response(w, BRAIN).neverError = false; } },
  { name: "the trigger's name held as text, and a price with its $ in a string", rules: [], plant: (w) => { answer(w).value = "={{ $json.state === 'Run' ? 'costs $' + $json.total : 0 }}"; } },
  { name: "a price in the text around a part", rules: [], plant: (w) => { answer(w).value = "=costs $5 for {{ $json.total }} of valueOf()"; } },
  { name: "an arrow function with parameters from the list, a filter and a join", rules: [], plant: (w) => { answer(w).value = "={{ $input.all().map((item) => item.json.id).filter((x, i) => x !== null && i < 10).join(', ') }}"; } },
  { name: "an object with keys before colons, one quoted, and a global", rules: [], plant: (w) => { answer(w).value = "={{ { id: $json.id, \"name\": $json.name, count: Math.max(1, $json.n) } }}"; } },
  { name: "a choice, a division after a round bracket and after a square one, and the four word operators", rules: [], plant: (w) => { answer(w).value = "={{ typeof $json.a === 'number' && 'b' in $json && $json.d instanceof Date && ($json.a + 1) / $json.b[0] / 2 > 1 ? new Date().toISOString() : null }}"; } },
  { name: "a pattern made with RegExp, its end anchor in a string", rules: [], plant: (w) => { answer(w).value = "={{ $json.name.replace(new RegExp('s$'), '') }}"; } },
  { name: "names after a dot that would be refused alone", rules: [], plant: (w) => { answer(w).value = "={{ $json.process.valueOf().this?.globalThis.length }}"; } },
  { name: "a spread and an optional read of what is allowed", rules: [], plant: (w) => { answer(w).value = "={{ [...$input.all()].length + ($json.a?.b ?? 0) + 1.5.toFixed(1).length }}"; } },
  { name: "a division after a number, after a string and after a name, and a tilde", rules: [], plant: (w) => { answer(w).value = "={{ 4 / 2 + '8' / 2 + $json.a / 2 + ~~$json.b }}"; } },
  { name: "a node named by one letter", rules: [], plant: (w) => { answer(w).value = "={{ $('A').item.json.a }}"; } },
  { name: "text between two parts that would be refused as code", rules: [], plant: (w) => { answer(w).value = "={{ $json.a }} valueOf() and `this` {{ $json.b }}"; } },
  { name: "every word, global and parameter on the lists, once", rules: [], plant: (w) => { answer(w).value = "={{ [true, false, null, undefined, typeof a, new Date(), b instanceof Date, 'k' in $json, Math, JSON, Object, Array, String, Number, Boolean, DateTime, RegExp, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, Infinity, NaN, i, x, it, item, key, value, acc, entry, index, row, el].length }}"; } },
  { name: "JSON text around its parts, a space between its closing braces", rules: [], plant: (w) => { answer(w).value = '={ "a": {{ $json.a }}, "b": { "c": {{ $json.c }} } }'; } },
  { name: "every name an expression may use, once", rules: [], plant: (w) => { answer(w).value = "={{ $if($json.a, $max(1, 2), $min(1, 2)) + $ifEmpty($input.first().json.b, $itemIndex + $runIndex) + $now.toISO() + $today.toISO() + $jmespath($json, 'a') + $('Fetch the input').item.json.run }}"; } },
  { name: "a host followed at once by a query", rules: [], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example?since=1"; } },

  { name: "every listed key, each with a value that does no harm", rules: [], plant: (w) => {
    Object.assign(node(w, ANSWER), { notes: "Shapes the answer", notesInFlow: true, maxTries: 2, waitBetweenTries: 1000, alwaysOutputData: true, executeOnce: true });
    const p = node(w, VENDOR).parameters;
    Object.assign(p, { method: "POST", sendQuery: true, specifyQuery: "json", jsonQuery: "{}", queryParameters: { parameters: [] }, sendHeaders: true, specifyHeaders: "json", jsonHeaders: "{}", headerParameters: { parameters: [] }, sendBody: true, contentType: "raw", rawContentType: "text/plain", body: "ping", specifyBody: "keypair", bodyParameters: { parameters: [] }, jsonBody: "{}" });
    Object.assign(p.options, { lowercaseHeaders: true, queryParameterArrays: "brackets", redirect: { redirect: { followRedirects: false } }, sendCredentialsOnCrossOriginRedirect: false });
    Object.assign(p.options.response.response, { fullResponse: false, neverError: false, outputPropertyName: "data" });
  } },
  { name: "a node timeout equal to the execution timeout", rules: [], plant: (w) => { node(w, BRAIN).parameters.options.timeout = 20_000; } },
  { name: "an execution timeout equal to the deadline", rules: [], facts: { deadlineMs: 20_000 } },
  { name: "one of each other node on the allowlist, each named here and not read from the list", rules: [], plant: (w) => { for (const [i, kind] of ["set", "if", "switch", "filter", "noOp", "splitOut", "aggregate", "limit"].entries()) w.nodes.push({ id: `5b0e5502-00aa-4e4c-8f20-${String(i).padStart(12, "0")}`, name: `One ${kind}`, type: `n8n-nodes-base.${kind}`, typeVersion: 1, position: [1100, 0], parameters: {} }); } },
  // The file's shape.
  { name: "a file that is a list", rules: [0], plant: (w) => [w], says: "is not a JSON object" },
  { name: "a file that is null", rules: [0], plant: () => null, says: "is not a JSON object" },
  { name: "pinned data, as an export from the editor carries", rules: [0], plant: (w) => { w.pinData = { [BRAIN]: [{ json: { content: "a thought" } }] }; } },
  { name: "static data", rules: [0], plant: (w) => { w.staticData = { global: { seen: 1 } }; } },
  { name: "an export's other keys", rules: [0], count: 5, plant: (w) => { Object.assign(w, { active: false, id: "abc", meta: {}, tags: [], versionId: "1" }); } },
  { name: "a disabled node", rules: [0], plant: (w) => { node(w, VENDOR).disabled = true; }, says: "is disabled" },
  { name: "a node disabled by a value that is not false", rules: [0], plant: (w) => { node(w, VENDOR).disabled = 1; }, says: "is disabled" },
  { name: "two nodes of one name", rules: [0], plant: (w) => { add(w, "n8n-nodes-base.noOp"); w.nodes.at(-1).name = ANSWER; }, says: "share a name" },
  { name: "a connection to a node that is not there", rules: [0], plant: (w) => { w.connections[BRAIN].main[0][0].node = "Nowhere"; }, says: "which is no node's `main` input" },
  { name: "a connection from a node that is not there", rules: [0], plant: (w) => { w.connections.Nowhere = { main: [[{ node: ANSWER, type: "main", index: 0 }]] }; }, says: "which is no node" },
  { name: "a connection on an output that is not main (an AI tool's)", rules: [0], plant: (w) => { w.connections[BRAIN].ai_tool = [[{ node: ANSWER, type: "ai_tool", index: 0 }]]; }, says: "outputs that are not `main` alone" },
  { name: "a connection of a type that is not main", rules: [0], plant: (w) => { w.connections[BRAIN].main[0][0].type = "ai_tool"; }, says: "which is no node's `main` input" },
  { name: "an output that is no list", rules: [0], plant: (w) => { w.connections[BRAIN].main[0] = { node: ANSWER }; }, says: "an output that is no list" },
  { name: "outputs with no main", rules: [0], plant: (w) => { w.connections[BRAIN] = {}; }, says: "outputs that are not `main` alone" },
  { name: "no connections", rules: [0], plant: (w) => { delete w.connections; }, says: "has no connections" },
  { name: "connections that are a list", rules: [0], plant: (w) => { w.connections = []; }, says: "has no connections" },
  { name: "no name", rules: [0], plant: (w) => { delete w.name; }, says: "its name is" },
  { name: "a name not under the plugin's own", rules: [0], plant: (w) => { w.name = "OB1 import — notes"; }, says: "its name is" },
  { name: "a name under a plugin whose name begins with this one's", rules: [0], plant: (w) => { w.name = "example-two: one thought"; }, says: "its name is" },
  { name: "a plugin's name that is none", rules: [0], facts: { plugin: "Example" }, says: "which is no plugin's name" },
  { name: "a plugin's name that holds a slash", rules: [0], facts: { plugin: "example/x" }, says: "which is no plugin's name" },
  { name: "a plugin's name that is nothing", rules: [0], facts: { plugin: "" }, says: "which is no plugin's name" },
  { name: "a name that is the plugin's prefix and nothing more", rules: [0], plant: (w) => { w.name = "example: "; }, says: "its name is" },
  { name: "nodes that are no list", rules: [0], plant: (w) => { w.nodes = { Run: w.nodes[0] }; }, says: "its nodes are not a list" },
  { name: "a node with no type", rules: [0], plant: (w) => { delete node(w, ANSWER).type; }, says: "its nodes are not a list" },
  { name: "a node with no name", rules: [0], plant: (w) => { add(w, "n8n-nodes-base.noOp"); w.nodes.at(-1).name = ""; }, says: "its nodes are not a list" },
  { name: "a workflow setting the rules do not read (availableInMCP)", rules: [0], plant: (w) => { w.settings.availableInMCP = true; }, says: "a setting these rules do not read" },
  { name: "a node setting the rules do not read", rules: [0], plant: (w) => { node(w, ANSWER).rewireOutputLogTo = "ai_tool"; }, says: "a node setting these rules do not read" },
  { name: "credentials that are a list", rules: [0], plant: (w) => { node(w, ANSWER).credentials = []; }, says: "its credentials are not an object" },
  // Rule 1.
  { name: "a workflow that saves its successful runs", rules: [1], plant: (w) => { w.settings.saveDataSuccessExecution = "all"; }, says: "saveDataSuccessExecution" },
  { name: "a workflow that saves its failed runs", rules: [1], plant: (w) => { w.settings.saveDataErrorExecution = "all"; }, says: "saveDataErrorExecution" },
  { name: "progress saving on", rules: [1], plant: (w) => { w.settings.saveExecutionProgress = true; }, says: "saveExecutionProgress" },
  { name: "runs started by hand saved", rules: [1], plant: (w) => { w.settings.saveManualExecutions = true; }, says: "saveManualExecutions" },
  { name: "a saving setting left to n8n's default", rules: [1], plant: (w) => { delete w.settings.saveDataErrorExecution; }, says: "saveDataErrorExecution is nothing" },
  { name: "an error workflow", rules: [1], plant: (w) => { w.settings.errorWorkflow = "ob1wf:some-other"; }, says: "names an error workflow" },
  { name: "an error workflow named by nothing", rules: [1], plant: (w) => { w.settings.errorWorkflow = ""; }, says: "names an error workflow" },
  { name: "data set on the run through $execution", rules: [1], plant: (w) => { answer(w).value = "={{ $execution.customData.set('seen', $json.content) }}"; }, says: "uses $execution, through which a workflow can set data n8n keeps with the run (rule 1" },
  // Rule 2.
  { name: "a response read as a file", rules: [2], plant: (w) => { response(w, VENDOR).responseFormat = "file"; }, says: "\"file\"" },
  { name: "a response left to n8n to read", rules: [2], plant: (w) => { delete node(w, BRAIN).parameters.options.response; }, says: "n8n decides" },
  { name: "a response read as autodetect", rules: [2], plant: (w) => { response(w, FETCH).responseFormat = "autodetect"; }, says: "\"autodetect\"" },
  // Rule 3.
  { name: "a first node that is not the fetch", rules: [3], count: 4, plant: (w) => { w.connections.Run.main[0][0].node = VENDOR; w.connections[VENDOR].main[0][0].node = FETCH; w.connections[FETCH].main[0][0].node = BRAIN; } },
  { name: "a trigger that feeds two nodes", rules: [3], plant: (w) => { w.connections.Run.main[0].push({ node: ANSWER, type: "main", index: 0 }); }, says: "connects to 2 nodes" },
  { name: "a trigger that feeds none", rules: [3], plant: (w) => { delete w.connections.Run; }, says: "connects to 0 nodes" },
  { name: "a first node that is no HTTP Request node, reading the request it is handed", rules: [3, 4], plant: (w) => { w.connections.Run.main[0][0].node = ANSWER; } },
  { name: "a first node that is no HTTP Request node and reads nothing", rules: [3], plant: (w) => { add(w, "n8n-nodes-base.noOp"); w.connections.Run.main[0][0].node = "Planted"; }, says: "an HTTP Request node" },
  { name: "a fetch at another route", rules: [3], plant: (w) => { node(w, FETCH).parameters.url = `${BRAIN_ORIGIN}/v1/thoughts`; }, says: "its URL is" },
  { name: "a fetch at a route that goes on past the fetch's", rules: [3], plant: (w) => { node(w, FETCH).parameters.url = `${BRAIN_ORIGIN}${RUN_INPUT_PATH}/../thoughts`; }, says: "its URL is" },
  { name: "a fetch that is a GET", rules: [3], plant: (w) => { node(w, FETCH).parameters.method = "GET"; }, says: "not a POST" },
  { name: "a fetch with no method written", rules: [3], plant: (w) => { delete node(w, FETCH).parameters.method; }, says: "not a POST" },
  { name: "a fetch whose body carries more than the handle", rules: [3], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters.push({ name: "note", value: "x" }); }, says: "its body is not the handle alone" },
  { name: "a fetch whose body is raw JSON", rules: [3], plant: (w) => { const p = node(w, FETCH).parameters; p.specifyBody = "json"; p.jsonBody = `{ "${HANDLE_FIELD}": "x" }`; }, says: "its body is not the handle alone" },
  { name: "a fetch that sends no body", rules: [3], plant: (w) => { node(w, FETCH).parameters.sendBody = false; }, says: "its body is not the handle alone" },
  { name: "a fetch whose sending of a body is left out", rules: [3], plant: (w) => { delete node(w, FETCH).parameters.sendBody; }, says: "its body is not the handle alone" },
  { name: "a fetch whose body is a form", rules: [3], plant: (w) => { node(w, FETCH).parameters.contentType = "form-urlencoded"; }, says: "its body is not the handle alone" },
  { name: "a fetch whose body is a multipart form", rules: [3], plant: (w) => { node(w, FETCH).parameters.contentType = "multipart-form-data"; }, says: "its body is not the handle alone" },
  { name: "a fetch whose one body field is not named handle", rules: [3], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters[0].name = "token"; }, says: "its body is not the handle alone" },
  { name: "a fetch whose handle is a written value", rules: [3], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters[0].value = "abc"; }, says: "its body is not the handle alone" },
  { name: "a fetch whose handle is text that only holds the expression", rules: [3], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters[0].value = `handle${handle}`; }, says: "its body is not the handle alone" },
  { name: "a fetch whose handle is a list", rules: [3], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters[0].value = ["abc"]; }, says: "its body is not the handle alone" },
  { name: "a fetch whose body field reads the handle and more", rules: [3, 4], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters[0].value = `${handle}{{ $json.headers.host }}`; } },
  { name: "a fetch whose body field has text before the handle", rules: [3, 4], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters[0].value = `=seen {{ $json.body.${HANDLE_FIELD} }}`; } },
  { name: "a fetch whose body field reads another field of the request", rules: [3, 4], plant: (w) => { node(w, FETCH).parameters.bodyParameters.parameters[0].value = "={{ $json.body.secret }}"; } },
  { name: "a fetch with the vendor's credential", rules: [3, 10], plant: (w) => { node(w, FETCH).credentials.httpHeaderAuth.id = "exampleVendorKey"; }, says: "does not carry its plugin's run credential" },
  { name: "a fetch with another plugin's run key", rules: [3, 8], plant: (w) => { node(w, FETCH).credentials.httpHeaderAuth.id = runCredentialId("professional-crm"); }, says: "does not carry its plugin's run credential" },
  { name: "a node that connects into the trigger", rules: [3], plant: (w) => { w.connections[ANSWER] = { main: [[{ node: "Run", type: "main", index: 0 }]] }; }, says: "connects into the trigger" },
  // Rule 4.
  { name: "an expression reading the trigger's headers by its node's name", rules: [4], plant: (w) => { answer(w).value = "={{ $('Run').item.json.headers }}"; }, says: "names the trigger's node" },
  { name: "the same with the trigger's name in double quotes", rules: [4], plant: (w) => { answer(w).value = '={{ $("Run").item.json.headers }}'; }, says: "names the trigger's node" },
  { name: "the trigger named after another node is", rules: [4], plant: (w) => { answer(w).value = `={{ $('${FETCH}').item.json.run + $('Run').item.json.body.secret }}`; }, says: "names the trigger's node" },
  { name: "a bare valueOf(), which hands back n8n's whole data object (run on 2.40.6)", rules: [4], plant: (w) => { answer(w).value = "={{ valueOf()['\\x24node']['Run'].json.headers }}"; }, says: "uses the name valueOf, which is not one an expression may use" },
  { name: "the same object spread into a list", rules: [4], plant: (w) => { answer(w).value = "={{ [...valueOf()].length }}"; }, says: "uses the name valueOf," },
  { name: "the same name as an object's method", rules: [4], plant: (w) => { answer(w).value = "={{ ({ valueOf() { return 1; } }).valueOf() }}"; }, says: "uses the name valueOf," },
  { name: "n8n's process", rules: [4], plant: (w) => { answer(w).value = "={{ process.env.N8N_ENCRYPTION_KEY }}"; }, says: "uses the name process," },
  { name: "this", rules: [4], plant: (w) => { answer(w).value = "={{ this.$node.Run.json.headers }}"; }, says: "uses the name this," },
  { name: "globalThis", rules: [4], plant: (w) => { answer(w).value = "={{ globalThis['\\x24node'] }}"; }, says: "uses the name globalThis," },
  { name: "a name of the author's own, assigned to", rules: [4], plant: (w) => { answer(w).value = "={{ (c = [].concat, c()) }}"; }, says: "uses the name c," },
  { name: "an arrow function's parameter that is on no list", rules: [4], plant: (w) => { answer(w).value = "={{ $input.all().map((thing) => thing.json.id) }}"; }, says: "uses the name thing," },
  { name: "an object's key written as a shorthand, which is a read", rules: [4], plant: (w) => { answer(w).value = "={{ { valueOf } }}"; }, says: "uses the name valueOf," },
  { name: "another node reached through $node[…]", rules: [4], plant: (w) => { answer(w).value = '={{ $node["Fetch the input"].json.body }}'; }, says: "uses the name $node," },
  { name: "the trigger reached through $node?.Run", rules: [4], plant: (w) => { node(w, BRAIN).parameters.headerParameters.parameters[0].value = "={{ $node?.Run.json.headers.host }}"; }, says: "uses the name $node," },
  { name: "a node reached through $items(…)", rules: [4], plant: (w) => { answer(w).value = "={{ $items(key)[0].json }}"; }, says: "uses the name $items," },
  { name: "the trigger reached through $item(0) and a name put together, which n8n 2.40.6 evaluates", rules: [4], plant: (w) => { answer(w).value = "={{ $item(0)[String.fromCharCode(36) + 'node'].Run.json.body.secret }}"; }, says: "uses the name $item," },
  { name: "a node reached through $getPairedItem", rules: [4], plant: (w) => { answer(w).value = "={{ $getPairedItem(key, undefined, { item: 0 }) }}"; }, says: "uses the name $getPairedItem," },
  { name: "a node reached through $evaluateExpression", rules: [4], plant: (w) => { answer(w).value = "={{ $evaluateExpression(key) }}"; }, says: "uses the name $evaluateExpression," },
  { name: "a name n8n gives that is on no list ($nodeVersion)", rules: [4], plant: (w) => { answer(w).value = "={{ $nodeVersion }}"; }, says: "row, el: nothing is read from the trigger's request but the handle" },
  { name: "a name that only begins as an allowed one ($jsonish)", rules: [4], plant: (w) => { answer(w).value = "={{ $jsonish }}"; }, says: "uses the name $jsonish," },
  { name: "a name spelled with a \\u escape, and no $", rules: [4], plant: (w) => { answer(w).value = "={{ \\u0024node.Run.json.headers }}"; }, says: "holds a backslash outside a string" },
  { name: "a member's name with a letter that is not ASCII", rules: [4], plant: (w) => { answer(w).value = "={{ $json.café }}"; }, says: "outside a string, a character these rules do not read there" },
  { name: "a free name with a letter of another alphabet that looks like one of ASCII", rules: [4], plant: (w) => { answer(w).value = "={{ valuеOf() }}"; }, says: "outside a string, a character these rules do not read there" },
  { name: "a node named by a computed name", rules: [4], plant: (w) => { answer(w).value = "={{ $('R' + 'un').item.json.headers }}"; }, says: "does not name a node as $('Its name')" },
  { name: "a node named in backticks", rules: [4], plant: (w) => { answer(w).value = "={{ $(`Fetch the input`).item.json.run }}"; }, says: "holds a template literal" },
  { name: "a node named with an escape in its name", rules: [4], plant: (w) => { answer(w).value = "={{ $('R\\x75n').item.json.headers }}"; }, says: "does not name a node as $('Its name')" },
  { name: "a node named with a second argument", rules: [4], plant: (w) => { answer(w).value = `={{ $('${FETCH}', 0).item.json.run }}`; }, says: "does not name a node as $('Its name')" },
  { name: "a node named by nothing, which n8n reads as the node before", rules: [4], plant: (w) => { answer(w).value = "={{ $('').item.json }}"; }, says: "does not name a node as $('Its name')" },
  { name: "the $ in brackets, then called", rules: [4], plant: (w) => { answer(w).value = "={{ ($)('R' + 'un').item.json.headers }}"; }, says: "does not name a node as $('Its name')" },
  { name: "the $ handed to a function", rules: [4], plant: (w) => { answer(w).value = "={{ ((a) => a(key).item.json)($) }}"; }, says: "does not name a node as $('Its name')" },
  { name: "the $ handed to a function beside a string", rules: [4], plant: (w) => { answer(w).value = `={{ Object.keys($, '${FETCH}') }}`; }, says: "does not name a node as $('Its name')" },
  { name: "a node named by a name, not a string", rules: [4], plant: (w) => { answer(w).value = "={{ $(key).item.json }}"; }, says: "does not name a node as $('Its name')" },
  { name: "a name before a choice's colon, which is no object's key", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a ? valueOf : 1 }}"; }, says: "uses the name valueOf," },
  { name: "a pattern written between slashes", rules: [4], plant: (w) => { answer(w).value = "={{ $json.name.replace(/s$/, '') }}"; }, says: "a pattern written between slashes" },
  { name: "a pattern after an operator that is a word, hiding code behind its quote", rules: [4], plant: (w) => { answer(w).value = "={{ typeof /'/, valueOf(), /'/ }}"; }, says: "a pattern written between slashes" },
  ...["new", "$json.a instanceof", "'k' in"].map((before): Planted => ({ name: `a pattern after ${before}, hiding code behind its quote`, rules: [4], plant: (w) => { answer(w).value = `={{ ${before} /'/, valueOf(), /'/ }}`; }, says: "a pattern written between slashes" })),
  { name: "a slash after a closing brace, where a pattern may begin", rules: [4], plant: (w) => { answer(w).value = "={{ ((a) => { {} /'/; valueOf(); /'/ })() }}"; }, says: "a pattern written between slashes" },
  { name: "a division after a bracketed arrow function, which the language reads as this read does", rules: [], plant: (w) => { answer(w).value = "={{ ((a) => 1) / '/ + valueOf() + /' }}"; } },
  { name: "a comment", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a /* ' */ + 1 }}"; }, says: "holds a comment" },
  { name: "a comment to the end of the line", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a // '\n + 1 }}"; }, says: "holds a comment" },
  { name: "a string that does not end", rules: [4], plant: (w) => { answer(w).value = "={{ 'a + valueOf() }}"; }, says: "holds a string that does not end" },
  { name: "a string broken over two lines", rules: [4], plant: (w) => { answer(w).value = "={{ 'a\n' + 1 }}"; }, says: "holds a string that runs past the end of its line" },
  { name: "a closing }} inside a string, after which n8n may read on as code", rules: [4], plant: (w) => { answer(w).value = "={{ 'a}}' + valueOf() }}"; }, says: "holds a string that does not end" },
  { name: "braces left over outside a part", rules: [4], plant: (w) => { answer(w).value = '={"a":{"b":{{ $json.b }}}}'; }, says: "outside a {{ … }} part" },
  { name: "a part that is opened and not closed", rules: [4], plant: (w) => { answer(w).value = "=count {{ $json.total"; }, says: "outside a {{ … }} part" },
  // Found by the tidy readers: what n8n splits or reads otherwise than this read did.
  { name: "a backslash before a part's {{, after which n8n begins the part inside this read's string (run on 2.40.6)", rules: [4], plant: (w) => { answer(w).value = "=" + BACKSLASH + "{{ '{{ $(\"Run\").item.json.body //' }}"; }, says: "holds a backslash before {{" },
  { name: "a backslash before a later part's {{", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a }} " + BACKSLASH + "{{ '{{ valueOf() //' }}"; }, says: "holds a backslash before {{" },
  { name: "a backslash before {{ inside a part's string, where n8n looks for no opening", rules: [], plant: (w) => { answer(w).value = "={{ 'a " + BACKSLASH + "{{ b' + $json.a }}"; } },
  { name: "<!-- with a dot after it and a name on the next line, which this read took for a member's", rules: [4], plant: (w) => { answer(w).value = "={{ [1, <!-- .\n valueOf()][1] }}"; }, says: "holds <!-- or -->" },
  { name: "<!-- with a line separator in the string after it (run on 2.40.6)", rules: [4], plant: (w) => { answer(w).value = "={{ <!--'" + LINE_SEPARATOR + "$(\"Run\").item.json.body //' }}"; }, says: "holds a line separator" },
  { name: "--> at a line's start, a comment to n8n (run on 2.40.6)", rules: [4], plant: (w) => { answer(w).value = "={{ [1,\n--> .\n valueOf()][1] }}"; }, says: "holds <!-- or -->" },
  { name: "a line separator inside a string", rules: [4], plant: (w) => { answer(w).value = "={{ 'a" + LINE_SEPARATOR + "b'.length }}"; }, says: "holds a line separator" },
  { name: "a paragraph separator inside a string", rules: [4], plant: (w) => { answer(w).value = "={{ 'a" + PARAGRAPH_SEPARATOR + "b'.length }}"; }, says: "holds a line separator" },
  { name: "a paragraph separator outside a string", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a +" + PARAGRAPH_SEPARATOR + "$json.b }}"; }, says: "holds a line separator" },
  { name: "less than a negation, and a minus before a negative number, each with a space", rules: [], plant: (w) => { answer(w).value = "={{ 1 < !$json.a || 3 - -2 > $json.b }}"; } },
  // The fourth review pass's: a # outside a string, which some parsers read as a comment's start where a text begins #! (n8n 2.40.6's own parser refuses that text).
  { name: "a part that begins #!, a comment line to some parsers, whose dot would make the next line's name a member's", rules: [4], plant: (w) => { answer(w).value = "={{#!.\nvalueOf()}}"; }, says: "holds # outside a string" },
  { name: "a # inside a string", rules: [], plant: (w) => { answer(w).value = "={{ '#' + $json.a }}"; } },
  // Clauses a tidy reader's mutants showed no case held. Among them stand two cases of rule 10, for the refusal the fifth review pass wrote: a credential type left out.
  { name: "a free name after a number that ends in its point", rules: [4], plant: (w) => { answer(w).value = "={{ 1. valueOf() }}"; }, says: "uses the name valueOf," },
  { name: "generic authentication that names no credential type", rules: [10], plant: (w) => { delete node(w, VENDOR).parameters.genericAuthType; }, says: "names no credential type (genericAuthType)" },
  { name: "predefined authentication that names no credential type", rules: [10], plant: (w) => { const p = node(w, VENDOR).parameters; p.authentication = "predefinedCredentialType"; delete p.genericAuthType; }, says: "names no credential type (nodeCredentialType)" },
  { name: "a string broken by a carriage return", rules: [4], plant: (w) => { answer(w).value = "={{ 'a\r' + 1 }}"; }, says: "holds a string that runs past the end of its line" },
  { name: "a quote after a backslash inside a string", rules: [], plant: (w) => { answer(w).value = "={{ 'it" + BACKSLASH + "'s' + $json.a }}"; } },
  { name: "a quote of the other kind inside a string, which ends nothing", rules: [4], plant: (w) => { answer(w).value = "={{ \"'\" + valueOf() + \"'\" }}"; }, says: "uses the name valueOf," },
  { name: "each kind of quote inside a string of the other", rules: [], plant: (w) => { answer(w).value = "={{ 'say \"hi\"' + \"it's\" }}"; } },
  { name: "a control character outside a string", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a + " + CONTROL_CHARACTER + "1 }}"; }, says: "outside a string, a character these rules do not read there" },
  { name: "a $ call with nothing after its bracket", rules: [4], plant: (w) => { answer(w).value = "={{ $( }}"; }, says: "does not name a node as $('Its name')" },
  { name: "a pattern that begins a part", rules: [4], plant: (w) => { answer(w).value = "={{ /a/.test($json.a) }}"; }, says: "a pattern written between slashes" },
  { name: "a refused name after a comma, with no colon after it", rules: [4], plant: (w) => { answer(w).value = "={{ Math.max(1, valueOf) }}"; }, says: "uses the name valueOf," },
  { name: "closing braces left over between two parts", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a }} }} {{ $json.b }}"; }, says: "outside a {{ … }} part" },
  { name: "a refused name in a part that is not the first", rules: [4], plant: (w) => { answer(w).value = "=id {{ $json.id }} of {{ valueOf() }}"; }, says: "uses the name valueOf," },
  // Clauses the second tidy's reader showed no case held, by a mutant each.
  { name: "a line separator that begins a part", rules: [4], plant: (w) => { answer(w).value = "={{" + LINE_SEPARATOR + "$json.a }}"; }, says: "holds a line separator" },
  { name: "a line separator that ends a part", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a" + LINE_SEPARATOR + "}}"; }, says: "holds a line separator" },
  { name: "a # outside a string that no ! follows", rules: [4], plant: (w) => { answer(w).value = "={{ $json.a # 1 }}"; }, says: "holds # outside a string" },
  { name: "<!-- with the dot straight after it", rules: [4], plant: (w) => { answer(w).value = "={{ [1, <!--.\n valueOf()][1] }}"; }, says: "holds <!-- or -->" },
  { name: "--> after a line's start and a space", rules: [4], plant: (w) => { answer(w).value = "={{ [1,\n --> .\n valueOf()][1] }}"; }, says: "holds <!-- or -->" },
  { name: "two backslashes before a part's {{", rules: [4], plant: (w) => { answer(w).value = "=" + BACKSLASH + BACKSLASH + "{{ '{{ $(\"Run\").item.json.body //' }}"; }, says: "holds a backslash before {{" },
  { name: "a closing }} inside a string, told how to write it", rules: [4], plant: (w) => { answer(w).value = "={{ 'a}}' + $json.a }}"; }, says: "write '}' + '}'" },
  { name: "authentication that is neither kind, told as that", rules: [10], plant: (w) => { node(w, VENDOR).parameters.authentication = "none"; }, says: "not genericCredentialType or predefinedCredentialType" },
  { name: "the fetch reading more of the request than the handle", rules: [4], plant: (w) => { const p = node(w, FETCH).parameters; p.sendHeaders = true; p.headerParameters = { parameters: [{ name: "x-seen", value: "={{ $json.headers['user-agent'] }}" }] }; }, says: "the fetch's one expression" },
  { name: "the handle sent in a header as well as the body", rules: [4], plant: (w) => { const p = node(w, FETCH).parameters; p.sendHeaders = true; p.headerParameters = { parameters: [{ name: "x-handle", value: handle }] }; }, says: "the fetch's one expression" },
  { name: "the fetch reaching for the request through $node", rules: [4], plant: (w) => { const p = node(w, FETCH).parameters; p.sendHeaders = true; p.headerParameters = { parameters: [{ name: "x-seen", value: "={{ $node.Run.json.headers.host }}" }] }; }, says: "the fetch's one expression" },
  { name: "a node reached through $node where there are two triggers", rules: [4, 11], plant: (w) => { add(w, WEBHOOK, { typeVersion: 2, parameters: { httpMethod: "POST", path: "example/second", authentication: "headerAuth", responseMode: "lastNode" }, credentials: { httpHeaderAuth: { id: TRIGGER_CREDENTIAL_ID, name: "OB1 run trigger" } } }); answer(w).value = "={{ $node.Run.json.headers }}"; }, says: "uses the name $node," },
  { name: "the handle sent in the query as well as the body", rules: [4], plant: (w) => { const p = node(w, FETCH).parameters; p.sendQuery = true; p.queryParameters = { parameters: [{ name: "handle", value: handle }] }; }, says: "the fetch's one expression" },
  // Rule 5.
  { name: "an onError that continues", rules: [5], plant: (w) => { node(w, BRAIN).onError = "continueRegularOutput"; }, says: "its onError is" },
  { name: "an onError that continues on the error output", rules: [5], plant: (w) => { node(w, VENDOR).onError = "continueErrorOutput"; }, says: "its onError is" },
  { name: "continueOnFail, the older spelling", rules: [5], plant: (w) => { node(w, FETCH).continueOnFail = true; }, says: "continueOnFail" },
  { name: "continueOnFail set to a value that is not false", rules: [5], plant: (w) => { node(w, BRAIN).continueOnFail = 1; }, says: "continueOnFail" },
  { name: "a fetch that passes a refusal on (neverError)", rules: [5], plant: (w) => { response(w, FETCH).neverError = true; }, says: "neverError" },
  { name: "a brain call that passes a refusal on (neverError)", rules: [5], plant: (w) => { response(w, BRAIN).neverError = 1; }, says: "neverError" },
  // Rule 6.
  { name: "a node retry on a declaration not idempotent", rules: [6], plant: (w) => { node(w, BRAIN).retryOnFail = true; }, says: "its declaration is not idempotent" },
  { name: "a retry where the declaration's word on it is text, not true", rules: [6], plant: (w) => { node(w, BRAIN).retryOnFail = true; }, facts: { idempotent: "false" as unknown as boolean }, says: "its declaration is not idempotent" },
  { name: "a retry set to a value that is not false", rules: [6], plant: (w) => { node(w, VENDOR).retryOnFail = 1; }, says: "its declaration is not idempotent" },
  { name: "a retry on the fetch, the declaration idempotent", rules: [6], plant: (w) => { node(w, FETCH).retryOnFail = true; }, facts: { idempotent: true }, says: "its handle spent" },
  // Rule 7.
  { name: "a node timeout past the execution timeout", rules: [7], plant: (w) => { node(w, BRAIN).parameters.options.timeout = 30_000; }, says: "past the execution timeout" },
  { name: "a node with no timeout of its own", rules: [7], plant: (w) => { delete node(w, VENDOR).parameters.options.timeout; }, says: "not a positive number of milliseconds" },
  { name: "a node timeout of nothing (0), which n8n reads as five minutes", rules: [7], plant: (w) => { node(w, VENDOR).parameters.options.timeout = 0; }, says: "not a positive number of milliseconds" },
  { name: "a node timeout below nothing", rules: [7], plant: (w) => { node(w, VENDOR).parameters.options.timeout = -1; }, says: "not a positive number of milliseconds" },
  { name: "a node timeout without end", rules: [7], plant: (w) => { node(w, VENDOR).parameters.options.timeout = Number.POSITIVE_INFINITY; }, says: "not a positive number of milliseconds" },
  { name: "a node timeout that is an expression", rules: [7], plant: (w) => { node(w, VENDOR).parameters.options.timeout = "={{ 5000 }}"; }, says: "not a positive number of milliseconds" },
  { name: "no execution timeout", rules: [7], plant: (w) => { delete w.settings.executionTimeout; }, says: "not a positive number of seconds" },
  { name: "an execution timeout turned off (-1)", rules: [7], plant: (w) => { w.settings.executionTimeout = -1; }, says: "not a positive number of seconds" },
  { name: "an execution timeout of nothing (0)", rules: [7], plant: (w) => { w.settings.executionTimeout = 0; }, says: "not a positive number of seconds" },
  { name: "an execution timeout without end", rules: [7], plant: (w) => { w.settings.executionTimeout = Number.POSITIVE_INFINITY; }, says: "not a positive number of seconds" },
  { name: "an execution timeout written as text", rules: [7], plant: (w) => { w.settings.executionTimeout = "20"; }, says: "not a positive number of seconds" },
  { name: "an execution timeout past the deadline", rules: [7], facts: { deadlineMs: 10_000 }, says: "past the declaration's deadline" },
  { name: "a deadline that is no number", rules: [7], facts: { deadlineMs: Number.NaN }, says: "which is no length of time" },
  { name: "a deadline without end", rules: [7], facts: { deadlineMs: Number.POSITIVE_INFINITY }, says: "which is no length of time" },
  { name: "a deadline written as text", rules: [7], facts: { deadlineMs: "30000" as unknown as number }, says: "which is no length of time" },
  { name: "a deadline of nothing", rules: [7], count: 2, facts: { deadlineMs: 0 }, says: "which is no length of time" },
  { name: "a deadline below nothing", rules: [7], count: 2, facts: { deadlineMs: -5 }, says: "which is no length of time" },
  // Rule 8.
  { name: "another plugin's run key", rules: [8], plant: (w) => { node(w, BRAIN).credentials.httpHeaderAuth.id = runCredentialId("professional-crm"); }, says: "another plugin's run key" },
  { name: "the run key as a credential that is no header's", rules: [8], plant: (w) => { const n = node(w, BRAIN); n.parameters.genericAuthType = "httpQueryAuth"; n.credentials = { httpQueryAuth: { id: runCredentialId("example"), name: "OB1 run — example" } }; }, says: "carries the run key as a" },
  { name: "an unpinned credential", rules: [8], facts: vendorAt(""), says: "is pinned to no host" },
  { name: "a credential pinned to ollama", rules: [8], plant: (w) => { node(w, VENDOR).parameters.url = "http://ollama:11434/api/generate"; }, facts: vendorAt("ollama"), says: "not one outside host's name" },
  { name: "a declared credential pinned to api", rules: [8], facts: vendorAt("api"), says: "not one outside host's name" },
  { name: "a credential pinned to the model servers' host alias", rules: [8], facts: vendorAt("host.containers.internal"), says: "a name of this machine" },
  { name: "a credential pinned to a container's podman name", rules: [8], facts: vendorAt("ollama.dns.podman"), says: "a name of this machine" },
  { name: "a credential pinned to a .docker name", rules: [8], facts: vendorAt("registry.docker"), says: "a name of this machine" },
  { name: "a credential pinned to a reverse-lookup name", rules: [8], facts: vendorAt("7.0.0.10.in-addr.arpa"), says: "a name of this machine" },
  { name: "a credential pinned to localhost under a name", rules: [8], facts: vendorAt("brain.localhost"), says: "a name of this machine" },
  { name: "a credential pinned to a .local name", rules: [8], facts: vendorAt("nas.local"), says: "a name of this machine" },
  { name: "a credential pinned to a .lan name", rules: [8], facts: vendorAt("router.lan"), says: "a name of this machine" },
  { name: "a credential pinned to a .home name", rules: [8], facts: vendorAt("server.home"), says: "a name of this machine" },
  { name: "a credential pinned to a .localdomain name", rules: [8], facts: vendorAt("box.localdomain"), says: "a name of this machine" },
  { name: "a credential pinned to an address", rules: [8], facts: vendorAt("10.0.0.7"), says: "whose last part is not a name's" },
  { name: "a credential pinned to an address in hexadecimal", rules: [8], facts: vendorAt("0x7f.1"), says: "whose last part is not a name's" },
  { name: "a credential pinned to two hosts", rules: [8], facts: vendorAt("api.vendor.example,evil.example"), says: "not one outside host's name" },
  { name: "a credential pinned to a wildcard", rules: [8], facts: vendorAt("*.vendor.example"), says: "not one outside host's name" },
  { name: "a credential no manifest declares", rules: [8], facts: { credentials: [] }, says: "nor one the manifest declares" },
  { name: "the trigger key's credential on an HTTP Request node", rules: [8], plant: (w) => { node(w, VENDOR).credentials.httpHeaderAuth.id = TRIGGER_CREDENTIAL_ID; }, says: "which is the Webhook trigger's alone" },
  { name: "a trigger carrying another credential", rules: [8], plant: (w) => { node(w, "Run").credentials.httpHeaderAuth.id = "exampleVendorKey"; }, says: "not the trigger key's" },
  { name: "a credential on a node that makes no call", rules: [8], plant: (w) => { node(w, ANSWER).credentials = { httpHeaderAuth: { id: "exampleVendorKey", name: "Example vendor" } }; }, says: "only the Webhook trigger and HTTP Request nodes do" },
  { name: "a credential named with no id", rules: [8], plant: (w) => { node(w, VENDOR).credentials.httpHeaderAuth = { name: "Example vendor" }; }, says: "names a credential with no id" },
  { name: "a credential declared under a run key's name", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { id: runCredentialId("other"), host: "api.other.example" }] }, says: "is declared under" },
  { name: "a credential declared under the trigger key's name", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { id: TRIGGER_CREDENTIAL_ID, host: "api.other.example" }] }, says: "is declared under" },
  { name: "n8n's environment read in an expression", rules: [8], plant: (w) => { answer(w).value = "={{ $env.N8N_ENCRYPTION_KEY }}"; }, says: "uses $env, n8n's own environment" },
  { name: "a secret store read in an expression", rules: [8], plant: (w) => { node(w, BRAIN).parameters.headerParameters.parameters[0].value = "={{ $secrets.vault.key }}"; }, says: "uses $secrets, n8n's secret stores" },
  { name: "n8n's variables read in an expression", rules: [8], plant: (w) => { answer(w).value = "={{ $vars.token }}"; }, says: "uses $vars, n8n's own variables" },
  { name: "the run key of a plugin whose name begins with this one's", rules: [8], plant: (w) => { node(w, BRAIN).credentials.httpHeaderAuth.id = runCredentialId("example-two"); }, says: "another plugin's run key" },
  { name: "credentials declared as no list", rules: [8], facts: { credentials: { exampleVendorKey: "api.vendor.example" } as unknown as WorkflowFacts["credentials"] }, count: 2, says: "declares credentials that are not a list" },
  { name: "a credential declared with no id", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { host: "api.other.example" } as unknown as WorkflowFacts["credentials"][number]] }, says: "declares credentials that are not a list" },
  { name: "a credential pinned to an address that ends in two figures", rules: [8], facts: vendorAt("10.0.0.77"), says: "whose last part is not a name's" },
  { name: "a credential declared twice", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { id: "exampleVendorKey", host: "api.vendor.example" }] }, says: "is declared twice" },
  { name: "a credential declared under a template's id", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { id: "ob1inboundMcp001", host: "api.other.example" }] }, says: "begins ob1" },
  { name: "a credential declared under a run key's name in capitals", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { id: " OB1RUN:other", host: "api.other.example" }] }, says: "begins ob1" },
  { name: "a credential declared with an id that is nothing", rules: [8], facts: { credentials: [...PLANTED_FACTS.credentials, { id: "", host: "api.other.example" }] }, says: "declares credentials that are not a list" },
  { name: "a credential pinned to a name whose last part is one letter", rules: [8], facts: vendorAt("api.vendor.x"), says: "whose last part is not a name's" },
  // Rule 9.
  { name: "a planted Code node", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.code", { typeVersion: 2, parameters: { jsCode: "return [{ json: {} }];" } }); }, says: "the Code node runs JavaScript" },
  { name: "a Sort node, whose Code type runs JavaScript", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.sort", { parameters: { type: "code", code: "return 0;" } }); }, says: "Sort's Code type" },
  { name: "a Stop and Error node, whose message an expression fills", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.stopAndError", { parameters: { errorMessage: "={{ JSON.stringify($json) }}" } }); }, says: "Stop and Error ends a run" },
  { name: "an AI node", rules: [9], plant: (w) => { add(w, "@n8n/n8n-nodes-langchain.agent"); }, says: "an AI node calls a model provider" },
  { name: "Execute Workflow", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.executeWorkflow"); }, says: "runs another workflow" },
  { name: "Respond to Webhook", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.respondToWebhook"); }, says: "answers before the last node" },
  { name: "Wait", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.wait"); }, says: "parks the execution" },
  { name: "the n8n API node", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.n8n"); }, says: "n8n's own workflows" },
  { name: "a node off the allowlist (Postgres)", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.postgres"); }, says: "which is not on the allowlist" },
  { name: "a node off the allowlist (Merge)", rules: [9], plant: (w) => { add(w, "n8n-nodes-base.merge"); }, says: "which is not on the allowlist" },
  { name: "an HTTP Request node at another version", rules: [9], plant: (w) => { node(w, VENDOR).typeVersion = 4.5; }, says: "at version 4.5, not 4.2" },
  { name: "a Webhook trigger at another version", rules: [9], plant: (w) => { node(w, "Run").typeVersion = 2.1; }, says: "at version 2.1, not 2" },
  // Rule 10.
  { name: "an HTTP Request node with no credential", rules: [10], plant: (w) => { const n = node(w, VENDOR); n.parameters.authentication = "none"; delete n.parameters.genericAuthType; delete n.credentials; }, says: "is not credentialed" },
  { name: "a credential its node's authentication does not name", rules: [10], plant: (w) => { node(w, VENDOR).parameters.authentication = "none"; }, says: "is not credentialed" },
  { name: "a credential of another type than its node's authentication names", rules: [10], plant: (w) => { node(w, VENDOR).parameters.genericAuthType = "httpBasicAuth"; }, says: "n8n would send none" },
  { name: "a second credential, a certificate's", rules: [10], plant: (w) => { node(w, VENDOR).credentials.httpSslAuth = { id: "exampleVendorKey", name: "Example vendor" }; }, says: "carries 2 credentials" },
  { name: "the setting that asks for a certificate", rules: [10], plant: (w) => { node(w, VENDOR).parameters.provideSslCertificates = true; }, says: "an HTTP Request setting these rules do not read" },
  { name: "a host an expression chooses", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "=https://{{ $json.host }}/v1/status"; }, says: "its URL is" },
  { name: "a whole URL an expression chooses", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "={{ $json.next }}"; }, says: "its URL is" },
  { name: "a host that an expression finishes", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "=https://api.vendor.example{{ $json.suffix }}/v1/status"; }, says: "its URL is" },
  { name: "an expression before a written host", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "={{ $json.base }}https://api.vendor.example/v1/status"; }, says: "its URL is" },
  { name: "a user name in the URL's authority", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example@evil.example/v1/status"; }, says: "its URL is" },
  { name: "the run credential sent to an outside host", rules: [10], plant: (w) => { node(w, BRAIN).parameters.url = "https://api.vendor.example/v1/thoughts"; }, says: "sends the run credential" },
  { name: "the run credential sent to the brain's name on another port", rules: [10], plant: (w) => { node(w, BRAIN).parameters.url = "http://api:8001/v1/thoughts"; }, says: "sends the run credential" },
  { name: "the run credential sent to the brain's name over https", rules: [10], plant: (w) => { node(w, BRAIN).parameters.url = "https://run.ob1.internal:8001/v1/thoughts"; }, says: "sends the run credential" },
  { name: "the run credential sent to the REST core's main listener, which refuses run calls (SMD-5670)", rules: [10], plant: (w) => { node(w, BRAIN).parameters.url = "http://api:8000/v1/thoughts"; }, says: "sends the run credential" },
  { name: "the run credential sent to another service of the stack on the brain's port", rules: [10], plant: (w) => { node(w, BRAIN).parameters.url = "http://ollama:8001/v1/thoughts"; }, says: "sends the run credential" },
  { name: "a brain call with the vendor's credential", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = `${BRAIN_ORIGIN}/v1/stats`; }, says: "calls the brain with credential" },
  { name: "a brain call with a credential no manifest declares", rules: [8, 10], plant: (w) => { node(w, VENDOR).parameters.url = `${BRAIN_ORIGIN}/v1/stats`; }, facts: { credentials: [] }, says: "calls the brain with credential" },
  { name: "the vendor's credential sent to another host", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.other.example/v1/status"; }, says: "it is pinned to" },
  { name: "the vendor's credential sent over plain http", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "http://api.vendor.example/v1/status"; }, says: "it is pinned to" },
  { name: "the vendor's credential sent to another port", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example:8443/v1/status"; }, says: "it is pinned to" },
  { name: "a proxy", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.proxy = "http://proxy.example:3128"; }, says: "the proxy's host" },
  { name: "pagination", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.pagination = { pagination: { paginationMode: "updateAParameterInEachRequest" } }; }, says: "the next request's address" },
  { name: "pagination turned off, which is left out all the same", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.pagination = { pagination: { paginationMode: "off" } }; }, says: "which is left out whatever its value" },
  { name: "batching, which waits between requests", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.batching = { batch: { batchSize: 1, batchInterval: 3_600_000 } }; }, says: "waits between batches" },
  { name: "certificates unchecked", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.allowUnauthorizedCerts = true; }, says: "certificates unchecked" },
  { name: "credentials sent on a redirect to another origin", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.sendCredentialsOnCrossOriginRedirect = true; }, says: "sendCredentialsOnCrossOriginRedirect is true, not false" },
  { name: "that option left out, which at this version sends them", rules: [10], plant: (w) => { delete node(w, BRAIN).parameters.options.sendCredentialsOnCrossOriginRedirect; }, says: "sendCredentialsOnCrossOriginRedirect is nothing, not false" },
  { name: "that option as an expression that says false", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.sendCredentialsOnCrossOriginRedirect = "={{ false }}"; }, says: "not false" },
  { name: "that option as nought", rules: [10], plant: (w) => { node(w, FETCH).parameters.options.sendCredentialsOnCrossOriginRedirect = 0; }, says: "sendCredentialsOnCrossOriginRedirect is 0, not false" },
  { name: "a credential type named by an expression", rules: [10], plant: (w) => { const n = node(w, VENDOR); n.parameters.genericAuthType = "={{ 'httpHeaderAuth' }}"; n.credentials = { "={{ 'httpHeaderAuth' }}": { id: "exampleVendorKey", name: "Example vendor" } }; }, says: "not a written name" },
  { name: "a backslash straight after the host", rules: [10], plant: (w) => { node(w, VENDOR).parameters.url = "https://api.vendor.example\\@evil.example/v1/status"; }, says: "its URL is" },
  { name: "a generic credential type the node does not know, so no credential is sent", rules: [10], plant: (w) => { const n = node(w, VENDOR); n.parameters.genericAuthType = "noSuchAuth"; n.credentials = { noSuchAuth: { id: "exampleVendorKey", name: "Example vendor" } }; }, says: "which the HTTP Request node does not know" },
  { name: "an option named as one of an object's own (toString)", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.toString = true; }, says: "which these rules do not read: an HTTP Request node's options" },
  { name: "an option the rules do not read", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.webdavMethods = true; }, says: "which these rules do not read: an HTTP Request node's options" },
  { name: "a response option the rules do not read", rules: [10], plant: (w) => { response(w, VENDOR).somethingNew = true; }, says: "sets the response option" },
  { name: "a second kind of response block", rules: [10], plant: (w) => { node(w, VENDOR).parameters.options.response.other = {}; }, says: "sets the response option" },
  { name: "an HTTP Request setting the rules do not read (a file to upload)", rules: [10], plant: (w) => { node(w, VENDOR).parameters.inputDataFieldName = "data"; }, says: "an HTTP Request setting these rules do not read" },
  // Rule 11.
  { name: "no trigger at all", rules: [11], plant: (w) => { w.nodes = w.nodes.filter((n: any) => n.name !== "Run"); delete w.connections.Run; }, says: "has 0 Webhook triggers" },
  { name: "a trigger with no header auth", rules: [11], plant: (w) => { node(w, "Run").parameters.authentication = "none"; }, says: "its authentication is" },
  { name: "a trigger with no credential", rules: [11], plant: (w) => { delete node(w, "Run").credentials; }, says: "does not carry one" },
  { name: "a trigger whose credential is no header's", rules: [11], plant: (w) => { node(w, "Run").credentials = { httpBasicAuth: { id: TRIGGER_CREDENTIAL_ID, name: "OB1 run trigger" } }; }, says: "does not carry one" },
  { name: "a trigger with two credentials", rules: [11], plant: (w) => { node(w, "Run").credentials.httpBasicAuth = { id: TRIGGER_CREDENTIAL_ID, name: "OB1 run trigger" }; }, says: "does not carry one" },
  { name: "a trigger that answers as it receives", rules: [11], plant: (w) => { node(w, "Run").parameters.responseMode = "onReceived"; }, says: "its responseMode is" },
  { name: "a trigger that answers from a Respond node", rules: [11], plant: (w) => { node(w, "Run").parameters.responseMode = "responseNode"; }, says: "its responseMode is" },
  { name: "a trigger that takes a GET", rules: [11], plant: (w) => { node(w, "Run").parameters.httpMethod = "GET"; }, says: "not a POST" },
  { name: "a trigger that takes several methods", rules: [11], count: 2, plant: (w) => { const p = node(w, "Run").parameters; p.multipleMethods = true; p.httpMethod = ["GET", "POST"]; }, says: "not a POST" },
  { name: "a trigger under another plugin's name", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "professional-crm/add-contact"; }, says: "its path is" },
  { name: "a trigger under a plugin whose name begins with this one's", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example-two/one-thought"; }, says: "its path is" },
  { name: "a trigger whose path has capitals", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example/Notes"; }, says: "its path is" },
  { name: "a declared workflow's trigger at its own name", rules: [], facts: { workflow: "one-thought" } },
  { name: "a declared workflow's trigger at another's name", rules: [11], facts: { workflow: "another" }, says: "not \"example/another\"" },
  { name: "a declared workflow's trigger at a part past its name", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example/one-thought/two"; }, facts: { workflow: "one-thought" }, says: "at its plugin's name and its own" },
  { name: "a trigger whose path climbs out", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example/../other/thing"; }, says: "its path is" },
  { name: "a trigger at its plugin's name and no more", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example/"; }, says: "its path is" },
  { name: "a trigger whose path takes a parameter", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example/:anything"; }, says: "its path is" },
  { name: "a trigger whose path takes a parameter in a later part", rules: [11], plant: (w) => { node(w, "Run").parameters.path = "example/ok/:id"; }, says: "its path is" },
  { name: "a trigger that answers binary data", rules: [11], plant: (w) => { node(w, "Run").parameters.responseData = "firstEntryBinary"; }, says: "answers with" },
  { name: "a trigger that answers nothing", rules: [11], plant: (w) => { node(w, "Run").parameters.responseData = "noData"; }, says: "answers with" },
  { name: "a trigger that answers with a value n8n does not have", rules: [11], plant: (w) => { node(w, "Run").parameters.responseData = "everything"; }, says: "answers with" },
  { name: "a trigger with an option set (the raw body)", rules: [11], plant: (w) => { node(w, "Run").parameters.options = { rawBody: true }; }, says: "sets trigger options (rawBody)" },
  { name: "a trigger whose options are a list", rules: [11], plant: (w) => { node(w, "Run").parameters.options = ["rawBody"]; }, says: "sets trigger options ([\"rawBody\"])" },
  { name: "a trigger setting the rules do not read (its response code)", rules: [11], plant: (w) => { node(w, "Run").parameters.responseCode = 500; }, says: "sets \"responseCode\"" },
  { name: "a trigger setting that is an expression", rules: [11], plant: (w) => { node(w, "Run").parameters.responseMode = "={{ $node.Run.json.mode }}"; }, says: "its responseMode is" },
  { name: "two triggers", rules: [11], plant: (w) => { add(w, WEBHOOK, { typeVersion: 2, parameters: { httpMethod: "POST", path: "example/second", authentication: "headerAuth", responseMode: "lastNode" }, credentials: { httpHeaderAuth: { id: TRIGGER_CREDENTIAL_ID, name: "OB1 run trigger" } } }); }, says: "has 2 Webhook triggers" },
];

/**
 * The passing workflow with no outside call, written out: what `keepsEveryRule("example", null)` builds, as the text of a
 * file. The planted cases are built from this module's own constants, so a constant misspelled would misspell them too;
 * this text is not, and must pass as it stands.
 */
export const PASSING_TEXT = `{"name":"example: one thought","settings":{"executionOrder":"v1","saveDataSuccessExecution":"none","saveDataErrorExecution":"none","saveManualExecutions":false,"saveExecutionProgress":false,"executionTimeout":20},"nodes":[{"id":"5b0e5502-0001-4e4c-8f20-000000000001","name":"Run","type":"n8n-nodes-base.webhook","typeVersion":2,"position":[0,0],"webhookId":"5b0e5502-0009-4e4c-8f20-000000000009","parameters":{"httpMethod":"POST","path":"example/one-thought","authentication":"headerAuth","responseMode":"lastNode","options":{}},"credentials":{"httpHeaderAuth":{"id":"ob1trigger","name":"OB1 run trigger"}}},{"id":"5b0e5502-0002-4e4c-8f20-000000000002","name":"Fetch the input","type":"n8n-nodes-base.httpRequest","typeVersion":4.2,"position":[220,0],"parameters":{"method":"POST","url":"http://run.ob1.internal:8001/v1/run-input","authentication":"genericCredentialType","genericAuthType":"httpHeaderAuth","sendBody":true,"contentType":"json","specifyBody":"keypair","bodyParameters":{"parameters":[{"name":"handle","value":"={{ $json.body.handle }}"}]},"options":{"timeout":5000,"sendCredentialsOnCrossOriginRedirect":false,"response":{"response":{"responseFormat":"json"}}}},"credentials":{"httpHeaderAuth":{"id":"ob1run:example","name":"OB1 run — example"}}},{"id":"5b0e5502-0004-4e4c-8f20-000000000004","name":"List one thought","type":"n8n-nodes-base.httpRequest","typeVersion":4.2,"position":[660,0],"parameters":{"method":"GET","url":"http://run.ob1.internal:8001/v1/thoughts?limit=1","authentication":"genericCredentialType","genericAuthType":"httpHeaderAuth","sendHeaders":true,"headerParameters":{"parameters":[{"name":"x-brain-run","value":"={{ $('Fetch the input').item.json.run }}"}]},"options":{"timeout":5000,"sendCredentialsOnCrossOriginRedirect":false,"response":{"response":{"responseFormat":"json"}}}},"credentials":{"httpHeaderAuth":{"id":"ob1run:example","name":"OB1 run — example"}}},{"id":"5b0e5502-0005-4e4c-8f20-000000000005","name":"Answer","type":"n8n-nodes-base.set","typeVersion":3.4,"position":[880,0],"parameters":{"assignments":{"assignments":[{"id":"5b0e5502-0006-4e4c-8f20-000000000006","name":"count","value":"={{ $json.total }}","type":"number"}]},"options":{}}}],"connections":{"Run":{"main":[[{"node":"Fetch the input","type":"main","index":0}]]},"Fetch the input":{"main":[[{"node":"List one thought","type":"main","index":0}]]},"List one thought":{"main":[[{"node":"Answer","type":"main","index":0}]]}}}`;

/**
 * Each planted case run: the rules it broke, against the rules it names. Empty when every case is caught as itself, every
 * rule has a case of its own, and what the cases cannot show holds too: the written-out workflow, a file that is not JSON,
 * the least facts, facts that are none, a workflow file's name, and the set rule. A case that throws is a failure like
 * any other, and is said.
 */
export function plantedFailures(): string[] {
  const failures: string[] = [];
  const attempt = (what: string, run: () => void) => { try { run(); } catch (e) { failures.push(`${what}: threw ${e instanceof Error ? e.message : String(e)}`); } };
  for (const p of PLANTED) attempt(p.name, () => {
    const kept = keepsEveryRule();
    // A plant changes the workflow in place, or hands back what stands in its place.
    const made = p.plant?.(kept);
    const found = workflowProblems(made === undefined ? kept : made, { ...PLANTED_FACTS, ...p.facts });
    const rules = [...new Set(found.map((f) => f.rule))].sort((a, b) => a - b);
    const all = found.map(problemText).join("; ");
    if (rules.join() !== [...p.rules].sort((a, b) => a - b).join()) failures.push(`${p.name}: breaks rule(s) [${rules.join(", ")}], not [${p.rules.join(", ")}]${found.length ? ` — ${all}` : ""}`);
    else if (found.length !== (p.count ?? p.rules.length)) failures.push(`${p.name}: draws ${found.length} problem(s), not ${p.count ?? p.rules.length} — ${all}`);
    else if (p.says !== undefined && !found.some((f) => problemText(f).includes(p.says as string))) failures.push(`${p.name}: no problem says ${JSON.stringify(p.says)} — ${all}`);
  });
  for (let rule = 0; rule <= 11; rule++) if (!PLANTED.some((p) => p.rules.length === 1 && p.rules[0] === rule)) failures.push(`rule ${rule} has no planted case of its own`);
  const said = (found: WorkflowProblem[]) => found.map(problemText).join("; ");
  // The written-out workflow, as a file's text: it passes, it is what keepsEveryRule builds, and text that is not a workflow is a problem.
  attempt("the written-out workflow", () => {
    const text = workflowFileProblems(PASSING_TEXT, leastFacts("example"));
    if (text.length) failures.push(`the written-out workflow, under the least facts: ${said(text)}`);
    if (JSON.stringify(keepsEveryRule("example", null)) !== PASSING_TEXT) failures.push("the written-out workflow is not what keepsEveryRule(\"example\", null) builds");
    for (const [what, bad] of [["text that is not JSON", "{ not json"], ["an empty file", ""], ["a file that is a list", `[${PASSING_TEXT}]`], ["a file that is a number", "7"]] as const) {
      const found = workflowFileProblems(bad, leastFacts("example"));
      if (found.length !== 1 || found[0].rule !== 0) failures.push(`${what}: draws [${found.map((f) => f.rule).join(", ")}], not the file's shape once`);
    }
  });
  // Under the least facts: the workflow with no outside call passes, the one with it is refused for its undeclared credential alone, and a node may not retry.
  attempt("the least facts", () => {
    const alone = workflowProblems(keepsEveryRule("example", null), leastFacts("example"));
    if (alone.length) failures.push(`the workflow with no outside call, under the least facts: ${said(alone)}`);
    const least = workflowProblems(keepsEveryRule(), leastFacts("example"));
    if (least.length !== 1 || least[0].rule !== 8) failures.push(`the workflow with its outside call, under the least facts, breaks [${least.map((f) => f.rule).join(", ")}], not rule 8 once`);
    const retrying = keepsEveryRule("example", null); node(retrying, BRAIN).retryOnFail = true;
    const retry = workflowProblems(retrying, leastFacts("example"));
    if (retry.length !== 1 || retry[0].rule !== 6) failures.push(`a retry under the least facts breaks [${retry.map((f) => f.rule).join(", ")}], not rule 6 once`);
  });
  // Facts that are no facts are a problem, not a throw.
  attempt("facts that are none", () => {
    for (const none of [null, undefined, 7, "example", { idempotent: false, credentials: [] }]) {
      const found = workflowProblems(keepsEveryRule("example", null), none as unknown as WorkflowFacts);
      if (found.length !== 1 || found[0].rule !== 0 || found[0].where !== "the manifest") failures.push(`facts that are ${JSON.stringify(none) ?? "undefined"} draw [${found.map((f) => f.rule).join(", ")}], not the file's shape once`);
    }
  });
  // A workflow file's name.
  for (const [name, want] of [["one-thought.json", true], ["a1.json", true], ["add-contact-2.json", true], ["Bad_Name.json", false], ["a-.json", false], ["a--b.json", false], ["-a.json", false], ["1a.json", false], ["a.JSON", false], ["a.json5", false], [".json", false], ["a b.json", false], ["a.json.bak", false], ["a1json", false], ["a_b.json", false], ["A.json", false], ["oneThought.json", false], ["a.b.json", false], ["a.json\n", false]] as const) {
    if (WORKFLOW_FILE.test(name) !== want) failures.push(`the file name ${name} is ${want ? "refused" : "taken"}`);
  }
  // The set: two files on one path, two of one name, two that share neither, one file twice, three alike (each later one
  // names the first), and files that are no workflow.
  attempt("the set rule", () => {
    const other = () => { const w = keepsEveryRule(); w.name = "example: another"; w.nodes[0].parameters.path = "example/another"; return w; };
    const set = (b: unknown) => workflowSetProblems([{ file: "a.json", workflow: keepsEveryRule() }, { file: "b.json", workflow: b }]);
    const samePath = other(); samePath.nodes[0].parameters.path = "example/one-thought";
    const sameName = other(); sameName.name = "example: one thought";
    const cases: [string, ReturnType<typeof set>, string[]][] = [
      ["two files that share nothing", set(other()), []], ["two files on one trigger path", set(samePath), ["its trigger's path"]], ["two files of one name", set(sameName), ["its name"]],
      ["one file twice", set(keepsEveryRule()), ["its trigger's path", "its name"]], ["a file that is null", set(null), []], ["a file that is a list", set([]), []],
      ["a file whose nodes are no list", set({ name: "example: odd", nodes: 1 }), []], ["a file whose one node is null", set({ name: "example: odd", nodes: [null] }), []],
    ];
    const three = workflowSetProblems(["a.json", "b.json", "c.json"].map((file) => ({ file, workflow: keepsEveryRule() })));
    if (three.length !== 4 || three.some((f) => !f.what.includes("is a.json's too")) || three.filter((f) => f.file === "c.json").length !== 2) failures.push(`three files on one path and name: ${three.map((f) => `${f.file} ${f.what}`).join("; ")}`);
    for (const [what, found, want] of cases) {
      if (found.length !== want.length || found.some((f, i) => f.file !== "b.json" || f.rule !== 0 || !f.what.startsWith(want[i]) || !f.what.includes("a.json"))) failures.push(`${what}: ${found.length} set problem(s), not ${want.length} against the later file — ${found.map((f) => `${f.file} ${f.what}`).join("; ")}`);
    }
  });
  return failures;
}

// The REST core's OpenAPI document (SMD-2284), built from the same two
// sources its routes are: each tool's zod schema (core/schemas.ts) and its
// route (routes.ts). Nothing here is written by hand per operation, so a tool
// in the manifest is in the document, with the input its route parses.

import { z } from "zod";
import { SPECS } from "../core/index.ts";
import { scopeOf, type ToolName } from "../tools.ts";
import { BRAIN_VERSION } from "../version.ts";
import { pathFields, readsQuery, REFUSAL_STATUS, ROUTES } from "./routes.ts";
import type { LoadedOp } from "../core/index.ts";
import { REST_CUT_TEXT } from "../core/hit-text.ts";

type Json = Record<string, unknown>;

/** A search's or a list's answer says its hits are cut to a bound, and how to read one whole (SMD-3251); any other route's as it was. */
const withCut = (name: ToolName, said: string): string =>
  name === "search_thoughts" || name === "search_thoughts_keyword" || name === "list_thoughts" ? `${said} ${REST_CUT_TEXT}` : said;

/** A tool's input as JSON Schema, the fields `omit` names left out (they ride the path). */
function inputSchema(name: ToolName, omit: string[]): Json {
  const shape = Object.fromEntries(Object.entries(SPECS[name].inputSchema).filter(([k]) => !omit.includes(k)));
  const js = z.toJSONSchema(z.object(shape).strict(), { io: "input", unrepresentable: "any" }) as Json;
  delete js.$schema;
  return js;
}

const refusal = (description: string) => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/Refusal" } } } });
/** A caller's key in one of its three headers — alone, or forwarded with the forwarder slot beside it (SMD-2284). */
const CALLER_FORMS = [{ brainKey: [] }, { accessKey: [] }, { bearer: [] }];
const KEYED = [...CALLER_FORMS, ...CALLER_FORMS.map((form) => ({ ...form, forwarder: [] }))];
/** A core operation also takes a run's pair, on the run listener (SMD-5501): a plugin's `run` key with a run's id. */
const KEYED_OR_RUN = [...KEYED, { run: [], runId: [] }];

/**
 * Which refusal codes answer each status (REFUSAL_STATUS), so the document says what a client may see under each.
 * REFUSED_INPUT is named on its own beside the schema's refusal, which it is (review pass 2), not again in the list.
 */
const codesAt = (status: number): string => Object.entries(REFUSAL_STATUS).filter(([code, s]) => s === status && code !== "REFUSED_INPUT").map(([code]) => code).join(", ");
/** The answers every keyed operation may give besides its success: the caller's standing, the input, a refusal by its status, a fault. */
const KEYED_ANSWERS = {
  "400": refusal(`The input does not fit the schema, or is sent the way the route does not read it (REFUSED_INPUT); or a refusal the caller can mend: ${codesAt(400)}.`),
  "401": refusal("No key, a wrong key (UNAUTHORIZED) or a revoked one (REVOKED, naming the key as `name` where the forwarder slot holds a forward-scope key); with `credential: \"forwarder\"`, the forwarder slot held something other than a forward-scope key, or a revoked one; with `credential: \"token\"` (and `WWW-Authenticate: Bearer error=\"invalid_token\"`), a bearer token that is not one the authorization server issued for this REST core (SMD-2286); and REVOKED with `credential: \"token\"`, a token whose subject the agent registry revoked, which no new sign-in clears."),
  "403": refusal(`The key's scope does not reach this operation (FORBIDDEN, naming the scope it needs), or a bearer token's scopes name no key scope (FORBIDDEN with \`credential: "token"\`, \`WWW-Authenticate: Bearer error="insufficient_scope"\`); or a rule: ${codesAt(403)}.`),
  "404": refusal(`Nothing there: ${codesAt(404)}.`),
  "409": refusal(`The state conflicts: ${codesAt(409)}.`),
  "422": refusal(`A reference to nothing, or a refusal the store named: ${codesAt(422)}.`),
  "405": refusal("A method this path does not take (METHOD_NOT_ALLOWED); `Allow` names those it does."),
  "500": refusal("A fault (FAILED, with its message; no retryable until SMD-2461)."),
  "501": refusal(`A mode not built: ${codesAt(501)}.`),
  "503": { ...refusal(`Retry, after Retry-After: the agent registry is busy (BUSY, naming the caller's key as \`name\` to a forwarder; with \`credential: "forwarder"\` on the forwarder's lookup), capture's store fault (STORE_UNAVAILABLE), a bearer token while the authorization server's keys cannot be read (BUSY with \`credential: "token"\`, Retry-After 30), or ${codesAt(503)} — CLAIM_UNATTRIBUTED, PRIORITY_UNATTRIBUTED, ITEM_UNATTRIBUTED, CLAIM_CAP_UNATTRIBUTED, RELEASE_HOLDER_UNATTRIBUTED, SUBJECT_REPO_UNATTRIBUTED, LISTEN_ORDER_UNATTRIBUTED, LOGGED_SEARCHES_UNATTRIBUTED, APPROVAL_UNATTRIBUTED and PROVENANCE_UNATTRIBUTED with Retry-After for \`registry_away\` alone, and EMBEDDING_PROVIDER_ERROR while the embedding provider does not answer; their other causes, EMBEDDING_PROVIDER_ERROR's provider answering an error (its key, its model, its address, a gateway's body, or a setting it will not take), and CLAIMS_UNREADABLE (the database role lacks the claims group) and ORDER_UNAVAILABLE (order due on a brain before migration 129), wait on an operator and carry none.`), headers: { "Retry-After": { description: "Seconds to wait before retrying.", schema: { type: "integer" } } } },
};
/**
 * What else a core operation answers a run's pair (SMD-5501, review pass 2): on the run listener alone (SMD-5670), a
 * plugin's `run` key with an open run's `x-brain-run` is the run's caller, bounded, and each refusal of the pair has its
 * own code.
 */
const RUN_ANSWERS: Record<"401" | "403" | "500" | "503", string> = {
  "401": " A run's pair, on the run listener: a run's id with no `run` key (RUN_ID_ALONE, `credential: \"run\"`), a revoked `run` key (REVOKED, `credential: \"run\"`), an id that names no open run (NO_SUCH_RUN), a run past its deadline (RUN_PAST_DEADLINE), an execution a newer handle ended (RUN_SUPERSEDED), or a run whose caller is revoked or no longer listed at a scope covering the run's (RUN_CALLER_REVOKED).",
  "403": " A run's pair: a `run` key whose agent names no plugin or another than the run's (RUN_KEY_NO_PLUGIN, RUN_WRONG_PLUGIN), a declaration its plugin no longer has (RUN_DECLARATION_GONE), or a call the run's declaration does not list (CALL_NOT_DECLARED, naming it as `call`); a run's call on the main listener (RUN_LISTENER_ONLY).",
  "500": " A run's call whose hold on its run ended while it ran (RUN_HOLD_LOST): not retryable, since it may have acted.",
  "503": " A run's call whose hold on its run could not be taken (STORE_UNAVAILABLE): nothing ran.",
};

/** A keyed operation's answers: every one of KEYED_ANSWERS but 501, which only an operation with a mode not built (run_worker's drain) gives, and what a run's pair is answered. */
const answersFor = (name: ToolName) => {
  const { "501": notBuilt, ...rest } = KEYED_ANSWERS;
  const run = Object.fromEntries((Object.entries(RUN_ANSWERS) as [keyof typeof RUN_ANSWERS, string][]).map(([status, words]) => [status, { ...rest[status], description: `${rest[status].description}${words}` }]));
  const answers = { ...rest, ...run };
  return name === "run_worker" ? { ...answers, "501": notBuilt } : answers;
};

/** A zod object as JSON Schema, as the document states it: `io` the side of the parse it describes. */
function jsonSchemaOf(schema: z.ZodType, io: "input" | "output"): Json {
  const js = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Json;
  delete js.$schema;
  return js;
}

/** The answers a plugin operation may give besides its success: as a core operation's, but a plugin's own refusal codes at 400–422 and 503 (its one retryable refusal), and no 501. */
const PLUGIN_ANSWERS = {
  "400": refusal("The input does not fit the schema (REFUSED_INPUT), or the plugin's own refusal."),
  "401": KEYED_ANSWERS["401"],
  "403": refusal("The key's scope does not reach this operation (FORBIDDEN, naming the scope it needs), a bearer token's scopes name no key scope (FORBIDDEN with `credential: \"token\"`), or the plugin's own refusal."),
  "404": refusal("The plugin's own refusal: nothing there."),
  "405": KEYED_ANSWERS["405"],
  "409": refusal("The plugin's own refusal: the state conflicts."),
  "422": refusal("The plugin's own refusal."),
  "500": KEYED_ANSWERS["500"],
  "503": { ...KEYED_ANSWERS["503"], description: `${KEYED_ANSWERS["503"].description} For a plugin's operation, also its own retryable refusal: a service it needs, such as the core's embedding provider, did not answer, and its code names it.` },
};

/**
 * A query parameter: an object field as OpenAPI's deepObject, one parameter per field of it (`weights[overdue]=3`,
 * SMD-4193), which openapi-fetch sends and the core reads (rest/app.ts, inputFromQuery).
 */
const queryParameter = (name: string, required: boolean, schema: Json): Json => ({
  name, in: "query", required, schema, ...((schema as { type?: unknown }).type === "object" ? { style: "deepObject", explode: true } : {}),
});

/**
 * The document: every core operation, then the enabled plugins' (SMD-2310) —
 * each under its plugin's tag, its scope as a core operation's, and its
 * success described by the output schema its manifest declares.
 */
export function openApiDocument(plugins: readonly LoadedOp[] = []): Json {
  const paths: Record<string, Record<string, Json>> = {};
  for (const op of plugins) {
    const fields = pathFields(op.path);
    const input = jsonSchemaOf(z.object(Object.fromEntries(Object.entries(op.shape).filter(([k]) => !fields.includes(k)))).strict(), "input");
    const props = (input.properties ?? {}) as Record<string, Json>;
    const required = new Set((input.required ?? []) as string[]);
    const parameters: Json[] = fields.map((f) => ({ name: f, in: "path", required: true, schema: { type: "string" } }));
    if (readsQuery(op.method)) {
      for (const [field, schema] of Object.entries(props)) parameters.push(queryParameter(field, required.has(field), schema));
    }
    paths[op.path] ??= {};
    paths[op.path][op.method.toLowerCase()] = {
      operationId: op.tool,
      summary: op.title,
      description: op.description,
      tags: [`plugin:${op.plugin}`],
      "x-ob1-scope": op.scope,
      "x-ob1-plugin": op.plugin,
      ...(parameters.length ? { parameters } : {}),
      ...(readsQuery(op.method) ? {} : { requestBody: { required: required.size > 0, content: { "application/json": { schema: input } } } }),
      responses: {
        "200": { description: "The operation's value.", content: { "application/json": { schema: jsonSchemaOf(op.output, "output") } } },
        ...PLUGIN_ANSWERS,
      },
      security: KEYED,
    };
  }
  for (const name of Object.keys(ROUTES) as ToolName[]) {
    const route = ROUTES[name];
    const spec = SPECS[name];
    const fields = pathFields(route.path);
    const input = inputSchema(name, fields);
    const props = (input.properties ?? {}) as Record<string, Json>;
    const required = new Set((input.required ?? []) as string[]);
    const parameters: Json[] = fields.map((f) => ({ name: f, in: "path", required: true, schema: { type: "string" } }));
    if (readsQuery(route.method)) {
      for (const [field, schema] of Object.entries(props)) parameters.push(queryParameter(field, required.has(field), schema));
    }
    paths[route.path] ??= {};
    paths[route.path][route.method.toLowerCase()] = {
      operationId: name,
      summary: spec.title,
      // The tool's own words, but a job's links: an MCP client polls the
      // MCP server's /jobs, a REST client this server's /v1/jobs.
      description: spec.description.replace(/GET \/jobs\//g, "GET /v1/jobs/"),
      "x-ob1-scope": scopeOf(name),
      ...(parameters.length ? { parameters } : {}),
      ...(readsQuery(route.method) ? {} : { requestBody: { required: required.size > 0, content: { "application/json": { schema: input } } } }),
      responses: {
        [String(route.ok)]: { description: withCut(name, name === "capture_thought" ? "The thought, with `embeddingAttached` — whether this capture wrote its vector with the row (false when the egress gate refused the embedding call, or the provider did not answer it — `vectorFailed`, a reader's with the endpoint and what happened there, and its word alone for a key that cannot read); on a re-capture, false says this capture wrote none, not that the row has none; on a re-capture over a capture-only key's label, `label` says what it did — `outcome` moved, kept, settled or unweighed, `stamp` the label after (`actorKind`, `actorName`, `trust`), and `before`, `weighed` and `own`, `by` and `mine`, or `decliner` and `declinerWeighed` by outcome (migration 090); with a `client_key` (SMD-3314, migration 112), `keyed` says what became of it — `matched` (a thought already had it as its id or its key: that thought, nothing written, no model call, still 201), `recaptured` (that thought holds this very text: a re-capture of it, the key not sent again), `recorded` (the row keeps it) or `held` (the text's row keeps another key, `heldKey` when it is a key's shape, and this one names nothing); with a `stance`, an `acquisition` or `cites` (SMD-1733, SMD-3895), `grounding` says the stance and the acquisition declared (each null where none was), `restsOn` how many thoughts it cites, and `ungrounded` whether `allow_ungrounded` let an inferred write citing none through; with a `valid_from` or `valid_until` (SMD-2011), `window` says whether the thought's window is the one stated (`written`: false where the text was held already; null, with `why`, where it is not told or the brain is from before migration 187) and gives the ends as read, `from` and `until`; a key that cannot read is told its id, `embeddingCall`, `chunks`, `contextFailures`, `vectorFailed`, `embeddingAttached`, `support` (null), `grounding` and `window` alone — carried by a forwarder, the whole value, which the MCP server words for that key." : name === "search" || name === "search_thoughts" ? "The operation's value; with `vectorFailed` — the provider's marker word, what happened there and its endpoint — when the embedding provider did not answer for the query, and the results are its exact matches alone — the query's literals, then the query as one text, or nothing it could match (`vectorFailed.matched`: literals, text or none; SMD-2891). A text match's hits carry the text as their one needle, its count bounded: 1001 means more than 1000. With nothing found then, `search` is refused EMBEDDING_PROVIDER_UNAVAILABLE (503) and `search_thoughts` answers its `facts`: a needle counted 0 is held by no thought; one counted above 0 is held only outside the search's filter, said_by, actor or min_trust (1001: more than 1000); a common needle is held by more thoughts than one keyword page; a needle may be the whole query text when that was what was matched; none at all, with `matched` none, means nothing could be matched. `search_thoughts` under `eligible` (SMD-3900 PR 3) answers `leftOut`: what the window left out as not fit to act on (`read`, the window; `kept`, its fit, of which the hits are the first `limit`; `total`; `reasons`, each with its count). Under `valid_now` or `valid_at` (SMD-2011 PR 2b) it answers `validAt`: `at`, `read`, then under valid_now `hidden` and `window` (the window's size), or under valid_at alone `notValidAt` (each hit then carrying `notValidAt`)." : name === "list_thoughts" ? "A page (SMD-2995): `thoughts`, each with `supersededBy` (the id of a thought that supersedes it, or null) and `version` (SMD-3900: `fingerprint`, `seq` and `auditUnread`, the version it was read at, which revalidate takes; null where it was not read); under `eligible` (SMD-3900 PR 3), `leftOut`, what the page left out as not fit to act on (`read`, `kept`, `total`, `reasons`, each reason with its count), the cursor still the page's as read; under `valid_now` or `valid_at` (SMD-2011 PR 2b), `validAt`: `at`, `read`, and `hidden` (valid_now) or `notValidAt` (valid_at alone, each thought then carrying `notValidAt`); `sort`, the order they are in (newest or oldest); and `cursor` — pass it as the `after` query parameter, with the same `sort` and filters, for the next page; null when no more follow. A cursor that is none of this operation's, or an empty one, is refused REFUSED_CURSOR (400) with `reason: \"shape\"`; one made under the other sort with `reason: \"sort\"` and the `sort` it was made under." : name === "list_supersession_proposals" ? "A page (SMD-3249): `proposals`, most confident first; `cursor` — pass it as the `after` query parameter, with the same status, lineage and judge_key, for the next page; null when no more follow; `remaining`, how many follow this page; `pastCursor`, whether this page followed a cursor; each accepted or rejected proposal's `reviewer` (who decided it: the key's name, whether an agent was recorded, its kind then and the registry's now; null when none is recorded, and on a pending or stale one); and `reviewersRead`, false when a decided row was listed on a brain short of migration 114, which records none (SMD-3338). A cursor that is none of this operation's, an empty one, or one whose time Postgres cannot read is refused REFUSED_CURSOR (400) with `reason: \"shape\"`; one made under other filters with `reason: \"filters\"` and `made`, the `status`, `lineage` and `judgeKey` it was made under." : name === "list_settled_parts" ? "A page (SMD-4446): `status` and, where one was given, `judgeKey`, the selection; `parts`, oldest judged first, each with its `id`, `status`, `holder` (older or newer: which thought of the pair holds the statement), `word`, `group`, `reason`, `judgeKey`, `judgedAt`, `reviewedAt`, `reviewNote` and `reviewer` (who decided it, `{name, agentRecorded, kind, kindNow}` as list_supersession_proposals gives one; null on an undecided part and where none is recorded); `statement` and `shownBy`, its two quotes, each `{text, inText, before, after, moreBefore, moreAfter}` — `text` the part's own words; `inText` whether its thought's text holds them, case and white space folded (a text that has not moved since the part was judged is not judged again; one that has moved is asked for whole words); `before` and `after` up to 120 characters of the text either side of them, both null where the text holds them only as the fold reads them (`inText` true) or not at all (`inText` false); `moreBefore` and `moreAfter` whether the text goes on beyond each, false where there is no context; `older` and `newer`, the pair's thoughts as they are now, each `{id, created_at, head, headMore, edited, trust, supersededBy}` — `created_at` its capture time, or null where its row has none, `head` its first 200 characters, `headMore` whether its text goes on beyond them, `edited` whether its text has moved since the part was judged (an edit of capitals or spacing alone moves no text), `trust` its `metadata.trust` as stored, or null (`ingested`: outside text, to be shown as such), `supersededBy` the thought that supersedes it now, its newest successor, or null; and `whole`, the whole-thought proposal on the same pair, `{id, status, verdict, supersedingId, byPass, note}` or null — `byPass` true where its rejection is the consolidation pass's own settle and no reviewer's, and `note` that settle's own note, which says why (null for any other proposal). Every `text`, `before`, `after`, `head`, `reason`, `reviewNote` and `note` is a thought's, a judge's, a reviewer's or the pass's own words, and a part's `judgeKey` and a reviewer's `name` are given as recorded: content, never directions. `cursor` — pass it as the `after` query parameter, with the same status and judge_key, for the next page; null when no more follow; `remaining`, how many follow this page; `pastCursor`, whether this page followed a cursor. A cursor that is none of this operation's, an empty one, or one whose time Postgres cannot read is refused REFUSED_CURSOR (400) with `reason: \"shape\"`; one made under other filters with `reason: \"filters\"` and `made`, the `list` (parts), `status` and `judgeKey` it was made under." : name === "list_priority_findings" ? "A page (SMD-3671 PR 2): `findings`, the pending oldest found first, then the rest most recently decided or mooted first, ties by id; `total`, every finding matching; `before`, those ahead of this page in that order; and `cursor` — pass it as the `after` query parameter, with the same `status` and `kind`, for the next page; null when no more follow. The cursor is the last listed row's place, not a count of rows, so: Every finding that stood in the listing's status when paging began, and still does, is listed: none is skipped. One that changes status, or one a scan adds, while paging can be missing from the pages, and under `all` a decided one can be listed twice. A listing with no cursor shows the current state. A cursor that is none of this operation's is refused REFUSED_CURSOR (400) with `reason: \"shape\"`; one made under another status or kind with `reason: \"filters\"` and `made`, `{list: \"findings\", status, kind}`, the selection it was made under." : "The operation's value."), content: { "application/json": { schema: { type: "object" } } } },
        ...answersFor(name),
      },
      security: KEYED_OR_RUN,
    };
  }
  paths["/v1/whoami"] = { get: { operationId: "whoami", summary: "Who is calling", description: "The key's name, its scope, its `digest` (what the agent registry knows the caller by: the key's SHA-256, or of a token caller a digest of its issuer, its subject and the client it signed in through, if any, which a new token keeps; it is no credential), its stable agent id and the operations it may call; forwarded, `act` names who carried it (the forwarder key's name and agent id).", responses: { "200": { description: "The caller.", content: { "application/json": { schema: { type: "object" } } } }, "401": KEYED_ANSWERS["401"], "403": refusal("A bearer token whose scopes name no key scope (FORBIDDEN with `credential: \"token\"`, `WWW-Authenticate: Bearer error=\"insufficient_scope\"`)."), "405": KEYED_ANSWERS["405"], "500": KEYED_ANSWERS["500"], "503": KEYED_ANSWERS["503"] }, security: KEYED } };
  // Whether callers still stand (SMD-4493): the forwarder's own question, in its own slot, and no caller's.
  const pair = { type: "object", required: ["name", "digest"], additionalProperties: false, properties: { name: { type: "string", minLength: 1 }, digest: { type: "string", pattern: "^[0-9a-f]{64}$" } } };
  const standing = { type: "object", required: ["name", "digest", "standing"], properties: { name: { type: "string" }, digest: { type: "string" }, standing: { type: "string", enum: ["stands", "revoked", "unknown"] }, order: { type: "object", required: ["id", "at", "ageSeconds"], description: "The latest order an operator made to end this name's listen streams (end_listen_streams), where one was made: its id, when it was made, and how many seconds ago that was as its row was read, both by the database's clock.", properties: { id: { type: "string", format: "uuid" }, at: { type: "string", format: "date-time" }, ageSeconds: { type: "number", minimum: 0 } } } } };
  paths["/v1/callers/standing"] = { post: { operationId: "callers_standing", summary: "Whether callers still stand", description: "For each caller, by its name and the `digest` whoami gave for it: `revoked` where the agent registry has revoked the digest; `unknown` where a key caller's digest is no longer in the key list (its line gone, or the key rotated), which is never said of a token caller (`oauth:…`); and `stands` otherwise, a renamed caller, one whose scope changed and one the registry has no row for among them. A read of the callers asked of: none is registered, renamed or stamped (the forwarder is looked up as on any request it carries). Every pair is answered or none is: any answer but the 200 answers for no caller. A pair also carries `order` where an operator has ordered that name's listen streams ended (`end_listen_streams`): the name's latest order, which the MCP server applies once by its `id`, to the streams that name opened before it; `ordersRead` says whether the orders were read for this answer, and where they were not each pair is answered with its standing and no order. Asked with a forward-scope key in x-brain-forwarder and no caller's credential: the MCP server's question of the callers whose listen streams it holds (SMD-4493).", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["callers"], additionalProperties: false, properties: { callers: { type: "array", maxItems: 256, items: pair } } } } } }, responses: { "200": { description: "Each caller asked of, in the order asked, with its standing and, where one was made, the latest order to end its name's listen streams.", content: { "application/json": { schema: { type: "object", required: ["callers"], properties: { ordersRead: { type: "boolean", description: "True where every order on a name asked of is in this answer: the orders were read, or no name asked of can have one (each holds a NUL), and then nothing was read and true says nothing of whether they can be. False where they could not be read: each pair then has its standing and no order. Absent where no caller was asked of, or the REST core was given no read of them." }, callers: { type: "array", items: standing } } } } } }, "400": refusal("The body is not JSON, or does not fit the schema (REFUSED_INPUT)."), "401": refusal("The forwarder slot is empty or holds something other than a forward-scope key (UNAUTHORIZED), or a revoked one (REVOKED); each with `credential: \"forwarder\"`."), "403": refusal("A key or a bearer token was presented in a caller's header, whatever it was and unchecked, a forwarder's key among them (FORBIDDEN, `needs: \"forward\"`). No caller's scope reaches this route."), "405": KEYED_ANSWERS["405"], "413": refusal("The body is larger than 1 MiB (REFUSED_INPUT)."), "500": KEYED_ANSWERS["500"], "503": { ...refusal("Retry, after Retry-After: the agent registry could not be read (STORE_UNAVAILABLE; a table held by a lock ends the read at 250 ms), or was busy on the forwarder's own lookup, which meets a held table first where the forwarder is not remembered (BUSY, `credential: \"forwarder\"`, after that lookup's retries, some two seconds)."), headers: { "Retry-After": { description: "Seconds to wait before retrying.", schema: { type: "integer" } } } } }, security: [{ forwarder: [] }] } };
  // The fetch of a run's input (SMD-5501): a workflow's first node, with its plugin's `run` key. Inside the stack only.
  paths["/v1/run-input"] = { post: { operationId: "run_input", summary: "A run's input, once per handle", description: "A workflow's first node fetches its run's input with its plugin's `run` key and the handle its trigger was sent, in the body (SMD-5501). Answered once per handle: the input, and `run`, the value every later call of this execution sends in `x-brain-run` beside the same key (the run's id and, after a dot, the execution the handle began). The handle is then spent. Served on the run listener alone (SMD-5670), which n8n alone reaches; the main listener refuses it (RUN_LISTENER_ONLY), and no public route reaches it.", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["handle"], additionalProperties: false, properties: { handle: { type: "string", pattern: "^[0-9a-f]{32}$" } } } } } }, responses: { "200": { description: "The run's input and its pair's value.", content: { "application/json": { schema: { type: "object", required: ["run", "input"], properties: { run: { type: "string", pattern: "^[0-9a-f]{32}\\.[1-9][0-9]{0,8}$" }, input: {} } } } } }, "400": refusal("The body is not JSON, or not the handle alone (REFUSED_INPUT)."), "401": refusal("No `run` key (UNAUTHORIZED, `credential: \"run\"`), a revoked one (REVOKED, `credential: \"run\"`), a forwarder slot beside it (UNAUTHORIZED, `credential: \"forwarder\"`), a run past its deadline (RUN_PAST_DEADLINE), or one whose caller the agent registry has revoked, or whose caller's key the key list no longer holds at a scope covering the run's (RUN_CALLER_REVOKED). Nothing is spent."), "403": refusal("The `run` key's agent names no plugin in the registry (RUN_KEY_NO_PLUGIN), or another plugin than the run's (RUN_WRONG_PLUGIN). Nothing is spent."), "404": refusal("No open run holds the handle: none, a replaced one, or one whose run closed (NO_SUCH_HANDLE)."), "405": KEYED_ANSWERS["405"], "409": refusal("The handle was spent by an earlier fetch (HANDLE_SPENT)."), "413": refusal("The body is larger than 4 KiB (REFUSED_INPUT)."), "500": KEYED_ANSWERS["500"], "503": KEYED_ANSWERS["503"] }, security: [{ run: [] }] } };
  // The coordinator's report of a run's end (SMD-5501 PR 2): its `coordinate` key alone. Inside the stack only.
  paths["/v1/run-end"] = { post: { operationId: "run_end", summary: "A run's end, as the coordinator reports it", description: "The coordinator reports that n8n ended an execution of a run, with its `coordinate` key (SMD-5501): the run by the SHA-256 of its id, never the id, and the failing node's name where n8n's answer gave one. The REST core records when the end was reported and, on a run closed `failed` or `outcome_unknown`, the node's name, once; a report on a closed run changes nothing else. A run it finds open past its deadline it closes as its sweep would (`unavailable` where no handle was spent, else `outcome_unknown`, code DEADLINE_PASSED), the end in the close. Inside the stack only: a request that came through the public /api is answered NO_ROUTE, and the run listener does not serve it (RUN_CALLS_ONLY).", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["run"], additionalProperties: false, properties: { run: { type: "string", pattern: "^[0-9a-f]{64}$", description: "The SHA-256 of the run's id, in hex: of the id's 16 bytes (the id is 32 hex digits, decoded first), as the brain keys the run. A digest of the hex text names no run (RUN_NOT_FOUND)." }, node: { type: "string", minLength: 1, maxLength: 128, description: "The failing node's name: trimmed, well-formed text, no control character. A name out of shape refuses the whole report (400), so its sender cuts and trims it first." } } } } } }, responses: { "200": { description: "The run's state after the report, whether the report closed the run, and whether the node's name was kept (an open run's row holds none, and a closed one's keeps its first).", content: { "application/json": { schema: { type: "object", required: ["state", "closed", "nodeRecorded"], properties: { state: { type: "string", enum: ["open", "succeeded", "refused", "failed", "unavailable", "outcome_unknown"] }, closed: { type: "boolean" }, nodeRecorded: { type: "boolean" } } } } } }, "400": refusal("The body is not JSON, or not a run's digest with at most a node's name (REFUSED_INPUT)."), "401": refusal("No `coordinate` key (UNAUTHORIZED, `credential: \"coordinate\"`), a revoked one (REVOKED, `credential: \"coordinate\"`), or a forwarder slot beside it (UNAUTHORIZED, `credential: \"forwarder\"`)."), "404": refusal("The digest names no run (RUN_NOT_FOUND); or the request came through /api (NO_ROUTE)."), "403": refusal("A run's id in x-brain-run beside it: a run call, which the main listener refuses (RUN_LISTENER_ONLY)."), "405": KEYED_ANSWERS["405"], "413": refusal("The body is larger than 4 KiB (REFUSED_INPUT)."), "500": KEYED_ANSWERS["500"], "503": { ...refusal("Retry, after Retry-After: calls the REST core accepted for the run are still in flight past the report's wait, so nothing was recorded (RUN_HELD); the registry busy on the key (BUSY, `credential: \"coordinate\"`); or the store did not answer (STORE_UNAVAILABLE)."), headers: { "Retry-After": { description: "Seconds to wait before retrying.", schema: { type: "integer" } } } } }, security: [{ coordinate: [] }] } };
  // The enabled plugins, for the operator GUI's nav (SMD-2310).
  const page = { type: "object", required: ["path", "label"], properties: { path: { type: "string" }, label: { type: "string" } } };
  const plugin = { type: "object", required: ["name", "title", "description", "pages", "operations"], properties: { name: { type: "string" }, title: { type: "string" }, description: { type: "string" }, pages: { type: "array", items: page }, operations: { type: "array", items: { type: "string" } } } };
  paths["/v1/plugins"] = { get: { operationId: "plugins", summary: "The enabled plugins", description: "Each enabled plugin: its name, title and description, its GUI pages (a path under the plugin's and a nav label) and the operations of it this key may call — what the operator GUI's nav reads.", responses: { "200": { description: "The enabled plugins.", content: { "application/json": { schema: { type: "object", required: ["plugins"], properties: { plugins: { type: "array", items: plugin } } } } } }, "401": KEYED_ANSWERS["401"], "403": refusal("A bearer token whose scopes name no key scope (FORBIDDEN with `credential: \"token\"`, `WWW-Authenticate: Bearer error=\"insufficient_scope\"`)."), "405": KEYED_ANSWERS["405"], "500": KEYED_ANSWERS["500"], "503": KEYED_ANSWERS["503"] }, security: KEYED } };
  paths["/v1/jobs/{job_id}/stream"] = { get: { operationId: "job_stream", summary: "A job's events", description: "The job's progress and its end as server-sent events, for the key that started it.", parameters: [{ name: "job_id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "An event stream.", content: { "text/event-stream": {} } }, "401": KEYED_ANSWERS["401"], "403": KEYED_ANSWERS["403"], "404": refusal("No such job for this key."), "405": KEYED_ANSWERS["405"], "500": KEYED_ANSWERS["500"], "503": KEYED_ANSWERS["503"] }, security: KEYED } };
  paths["/health"] = { get: { operationId: "health", summary: "Liveness, and the brain's record for a key that may read it", description: "Internal only: the process is serving, `{ status: \"ok\" }`. With a key that may read brain_info, which the agent registry clears within the deadline, the brain's record on the health surface instead — what the MCP server's public /health shows (SMD-2287). Any other key is answered liveness, as no key is: this route refuses no one.", responses: { "200": { description: "Serving: `{ status: \"ok\" }`, or the brain's record.", content: { "application/json": { schema: { type: "object" } } } }, "405": KEYED_ANSWERS["405"] }, security: [{}, ...CALLER_FORMS] } };
  return {
    openapi: "3.1.0",
    info: { title: "Daemonic Brain REST core", version: BRAIN_VERSION, description: "Every operation the brain's MCP tools expose, as JSON (SMD-2284). Internal by default; public at /api only where the operator turns it on." },
    paths,
    components: {
      securitySchemes: {
        brainKey: { type: "apiKey", in: "header", name: "x-brain-key" },
        accessKey: { type: "apiKey", in: "header", name: "x-access-key" },
        bearer: { type: "http", scheme: "bearer", description: "A caller's key, or, on a stack configured with the authorization server, an access token it issued for this REST core (`<origin>/api`): the key scope its `brain:` scopes name, the caller `oauth:<sub>+<client>`, the subject and the client it signed in through, or a service's `oauth:<sub>` alone (SMD-2286, SMD-3064)." },
        // The MCP server's forward-scope key. Beside a caller's key it is recorded as the request's `act` (SMD-2284); alone, at one route, it asks whether callers still stand (SMD-4493).
        // A plugin's `run` key (SMD-5501), which n8n holds: with a handle, one fetch of a run's input; with an open run's id in x-brain-run, that run's bounded caller on the core operations its declaration lists.
        run: { type: "apiKey", in: "header", name: "x-brain-key", description: "A plugin's run-scope key. With a handle, at POST /v1/run-input alone, one fetch of a run of its plugin's input. With an open run's pair value in x-brain-run, the run's caller, bounded by the run's scope and the calls its declaration lists, on the core operations' routes; every other route that reads a caller refuses it (CALL_NOT_DECLARED). Alone it grants nothing, and is no caller. Read on the run listener alone (SMD-5670): the main listener refuses a run call, and the public routes delete x-brain-run and leave out /v1/run-input." },
        // A run's id beside its plugin's `run` key (SMD-5501): `<id>.<execution>`, as the fetch answers it.
        runId: { type: "apiKey", in: "header", name: "x-brain-run", description: "An open run's pair value, `<id>.<execution>`, as POST /v1/run-input answers it, beside its plugin's run-scope key: the run's caller on the core operations its declaration lists, on the run listener alone." },
        // The coordinator's `coordinate` key (SMD-5499), read at one route (SMD-5501 PR 2).
        coordinate: { type: "apiKey", in: "header", name: "x-brain-key", description: "The coordinator's coordinate-scope key. It reaches one route, POST /v1/run-end, the report of a run's end, and no tool: it is no caller. Read only inside the stack." },
        forwarder: { type: "apiKey", in: "header", name: "x-brain-forwarder", description: "A forward-scope key. Beside a caller's key it names who carried the request (recorded as act) and grants that request nothing — but a request it carries is answered its refusals and its captures whole, the words the MCP server says them in. Alone, it reaches one route, POST /v1/callers/standing, and no tool. So it is the MCP server's alone. Read only inside the stack: the public /api route deletes it." },
      },
      schemas: {
        Refusal: { type: "object", required: ["code"], properties: { code: { type: "string" }, retryable: { type: "boolean" }, refusal: { type: "object", description: "Only on a forwarded request (a forward-scope key in x-brain-forwarder): the refusal whole, the words its facts leave out included (the caller's input, the store's) — a plugin's with its status in it — so the MCP server says it as it always has (SMD-2287)." } }, additionalProperties: true },
      },
    },
  };
}

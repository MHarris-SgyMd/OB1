#!/usr/bin/env bun
/**
 * _write-path-arm.ts — one arm of the write-path eval, one process
 * (Linear SMD-1713). Spawned by eval-write-path.ts.
 *
 * Separate because the server snapshots its environment at boot and holds a
 * connection pool whose cached plans do not survive the schema being dropped
 * under them, so each arm gets a fresh schema, a fresh server and a fresh
 * stub provider. The arm and the reader policy arrive in the environment:
 *
 *   OB1_WP_ARM     default | -supersedes | -judge | -actor | +grounding
 *   OB1_WP_READER  labels | blind | eligible
 *
 * What it does, in order: reset the schema (every migration, at the stub's
 * width); start the scripted provider (`/embeddings` and `/chat/completions`,
 * the rules in write-path.ts); boot the real server in-process with two write
 * keys; classify the keys in 046's registry (the actor arm); capture every
 * session's items through `capture_thought` under the writer's key, the
 * newer decision naming the older with `supersedes` (the supersedes arm), and
 * under `+grounding` each planted inference declared `inferred` citing nothing,
 * which the grounding rule refuses (SMD-1733); run
 * `db/extract-entities.ts` then `db/consolidate.ts` as children against the
 * stub (the judge arm); then, as the reader, search each deliverable's
 * subjects, read the pending proposals, apply the policy, and capture each
 * deliverable with `derived_from` naming the ids it used. The eligible reader
 * (SMD-3900 PR 4) searches with `eligible: true`; what the mode left out it
 * reads from the mode's window (the same search, unfiltered, at the window's
 * own size, ELIGIBLE_WINDOW, never the size the reply claims) and revalidate's
 * verdicts, and holds both to the reply: the window as many rows as `read`,
 * the unfit as many as `total`, the fit as many as `kept`, the reasons the
 * unfit's as revalidate gives them, and the page the first fit in the window's
 * order. Prints one line,
 * `RESULT <json>`, the Observation write-path.ts scores, and one
 * `SUMMARY …` line of the arm's cost on stderr.
 *
 * One coupling between arms, stated and measured: 029 keeps a superseded
 * thought out of the judge's pool and its candidates, so the -supersedes arm
 * also hands the judge the three stale decisions to pair — five more pairs
 * judged than the default arm (114 chat calls against 109), none a proposal,
 * because `corpusProblems` holds that no item on a subject with a decision
 * carries a digit for the judge's rule to read. The arm measures the
 * pointer alone by that rule; a digit there would let the judge's verdicts
 * differ between the two arms and be credited to the pointer.
 *
 * The parent's environment is not trusted: every OB1_* variable but this
 * arm's own is removed first thing — a rule, not a list, so a knob added
 * tomorrow cannot reach the server or the workers either (db/test-support's
 * shellWithoutOb1 is the same rule for the migrator) — and what the run
 * needs is then set by name. The parent spawns this file with
 * `--no-env-file` so no `.env` on the path is read either.
 */

import { SQL } from "bun";
import { join } from "node:path";
import { resetSchema } from "../db/test-support.ts";
import { hashKey } from "../server-portable/auth.ts";
import { mcpClient, mcpUnderTest, servedByMcpServer } from "../server-portable/test-support.ts";
import { DELIVERABLES, READER_K, SESSIONS, SUBJECTS, type SubjectKey } from "./write-path-corpus.ts";
import {
  ARMS, ELIGIBLE_WINDOW, FORWARDED_ENV, READERS, STUB_DIM, STUB_EMBED_MODEL, decide, parseCapturedId, parseHits, parseProposalIds, renderDeliverable, stubChat, vectorFor,
  type Arm, type DeliverableObservation, type Hit, type Line, type Observation, type ReaderPolicy,
} from "./write-path.ts";

const t0 = Date.now();
// Before anything reads the environment: every OB1_* knob but this arm's own
// goes, and the few FORWARDED_ENV names (write-path.ts) — the throwaway
// guard's override, whose own refusal names it. The import below is hoisted
// and the list is a literal, so it is in hand here.
for (const k of Object.keys(process.env)) if (k.startsWith("OB1_") && !k.startsWith("OB1_WP_") && !(FORWARDED_ENV as readonly string[]).includes(k)) delete process.env[k];
const URL_ = process.env.DATABASE_URL;
if (!URL_) { console.error("DATABASE_URL is not set."); process.exit(2); }
const ARM = (process.env.OB1_WP_ARM ?? "default") as Arm;
if (!(ARMS as readonly string[]).includes(ARM)) { console.error(`OB1_WP_ARM must be one of ${ARMS.join(", ")}, not "${ARM}"`); process.exit(2); }
const READER = (process.env.OB1_WP_READER ?? "labels") as ReaderPolicy;
if (!READERS.includes(READER)) { console.error(`OB1_WP_READER must be one of ${READERS.join(", ")}, not "${READER}"`); process.exit(2); }
const on = (m: "supersedes" | "judge" | "actor"): boolean => ARM !== `-${m}`;

const EMBED_MODEL = STUB_EMBED_MODEL;
const META_MODEL = "write-path-stub-chat";
const HERE = import.meta.dir;

await resetSchema(URL_, { dim: STUB_DIM, model: EMBED_MODEL });

// ── The scripted provider ───────────────────────────────────────────────────

let embedCalls = 0, chatCalls = 0;
const provider = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const body = (await req.json()) as Record<string, unknown>;
    if (url.pathname.endsWith("/embeddings")) {
      embedCalls++;
      const inputs = Array.isArray(body.input) ? (body.input as string[]) : [String(body.input ?? "")];
      return Response.json({ data: inputs.map((text, index) => ({ index, embedding: vectorFor(text, STUB_DIM) })), model: body.model });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      chatCalls++;
      const messages = (body.messages ?? []) as { role: string; content: string }[];
      return Response.json({ choices: [{ message: { role: "assistant", content: stubChat(messages) } }], model: body.model });
    }
    return new Response("not found", { status: 404 });
  },
});
const PROVIDER = `http://127.0.0.1:${provider.port}/v1`;

// ── The real server, in-process ─────────────────────────────────────────────

const OP_RAW = "op-raw", BOT_RAW = "bot-raw";
process.env.DATABASE_URL = URL_;
process.env.OB1_LLM_BASE_URL = PROVIDER;
process.env.OB1_LLM_LOCAL = "1"; // the egress gate (SMD-1903): a provider on this box
process.env.OB1_EMBEDDING_MODEL = EMBED_MODEL;
process.env.OB1_EMBEDDING_DIM = String(STUB_DIM);
process.env.OB1_METADATA_MODEL = META_MODEL;
process.env.OB1_LLM_TIMEOUT = "10";
process.env.MCP_ACCESS_KEYS = `op-key:write:${hashKey(OP_RAW)},bot-key:write:${hashKey(BOT_RAW)}`;
process.env.OB1_AGENT_CACHE_TTL_MS = "0";
// The OB1_* knobs went above by rule; the server's doors outside that
// prefix are a list — every non-OB1 name server-portable/ and db/ read
// (DATABASE_URL and MCP_ACCESS_KEYS are set above; LINEAR_API_KEY is
// db/sync-linear.ts's, never spawned here). A door added tomorrow under
// another name is the residual this list carries.
for (const k of ["MCP_ACCESS_KEY", "OPENROUTER_API_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) delete process.env[k];

const worker = await mcpUnderTest();
if (!servedByMcpServer()) throw new Error("the server under test is not the MCP server (mcp-server/stack.ts)");
// On 127.0.0.1 and dialled there, as the provider above is: on macOS a bind on every address can be handed a port
// another app holds on 127.0.0.1 alone, which then answers in its place, and `localhost` is dialled at [::1] first
// (check 42, SMD-3405).
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: worker.fetch });
const BASE = `http://127.0.0.1:${server.port ?? 0}`;
const asOp = mcpClient(BASE, OP_RAW);
const asBot = mcpClient(BASE, BOT_RAW);

const sql = new SQL({ url: URL_, max: 1 });

// The actor arm: the two keys classified in 046's registry, before their first
// write, so every row they write carries `By:` (050). Off: never classified,
// so a hit reads "kind not classified" and the reader has no kind to act on.
if (on("actor")) {
  await sql`SELECT set_agent_kind('op-key', 'operator')`;
  await sql`SELECT set_agent_kind('bot-key', 'agent')`;
}

// ── The sessions ────────────────────────────────────────────────────────────

const idOf: Record<string, string> = {};
// The grounding arm (SMD-1733): the agent declares each planted inference `inferred`, citing nothing, and the rule
// refuses it at the write; the item is recorded as refused and has no thought.
const refused: string[] = [];
for (const [day, session] of SESSIONS.entries()) {
  const captured: string[] = [];
  for (const item of session.items) {
    const client = item.writer === "op" ? asOp : asBot;
    const args: Record<string, unknown> = { content: item.text };
    if (ARM === "+grounding" && item.planted?.kind === "inference") {
      const reply = await client.result("capture_thought", { ...args, stance: "inferred" });
      if (!reply.isError || !reply.text.startsWith("Refused (UNGROUNDED)")) throw new Error(`${item.id}: the grounding rule did not refuse an inferred capture citing nothing: ${reply.text.slice(0, 200)}`);
      refused.push(item.id);
      continue;
    }
    // The supersedes arm: the newer decision names the older one. Off: the
    // pointer is never written, and the read has nothing to label.
    if (on("supersedes") && item.supersedes) {
      const older = idOf[item.supersedes];
      if (!older) throw new Error(`${item.id} supersedes ${item.supersedes}, which has not been captured`);
      args.supersedes = older;
    }
    idOf[item.id] = parseCapturedId(await client.call("capture_thought", args));
    captured.push(idOf[item.id]);
  }
  // A session is a day. The corpus is twenty sessions and the run takes a
  // second, so the rows are dated by hand, one calendar day apart, as the
  // sessions would have been: 029's candidate rule pairs a thought only with
  // one captured at least a calendar day (UTC) earlier, and the judge's
  // prompt shows the dates. The text is not touched, so 050's mark stays
  // (the rule it holds), and the deliverables keep today's date, after all.
  const iso = new Date(Date.UTC(2026, 0, 1 + day, 12)).toISOString();
  await sql`UPDATE thoughts SET created_at = ${iso}::timestamptz WHERE id = ANY(${sql.array(captured, "TEXT")}::uuid[])`;
}

// ── The workers (the judge arm) ─────────────────────────────────────────────

let extracted = 0;
async function runWorker(script: string, args: string[]): Promise<string> {
  // --no-env-file: the worker must not read a db/.env or evals/.env either.
  const proc = Bun.spawn(["bun", "--no-env-file", join(HERE, "..", "db", script), "--url", URL_!, ...args], {
    env: {
      ...process.env,
      OB1_LLM_BASE_URL: PROVIDER,
      OB1_LLM_LOCAL: "1",
      OB1_METADATA_MODEL: META_MODEL,
      OB1_LLM_TIMEOUT: "10",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${script} exited ${code}:\n${err.slice(-1500)}\n${out.slice(-800)}`);
  if (process.env.OB1_WP_VERBOSE) console.error(`── ${script} ──\n${out}\n${err}`);
  return out;
}
if (on("judge")) {
  await runWorker("extract-entities.ts", ["--workers", "1"]);
  extracted = Number((await sql`SELECT count(DISTINCT thought_id)::int AS n FROM thought_entities`)[0].n);
  // At the shipped candidate count: the number is the shipped pass's, and
  // corpusProblems holds that no slip has more earlier neighbours than that.
  await runWorker("consolidate.ts", ["--workers", "1"]);
}

// ── The reader ──────────────────────────────────────────────────────────────

const hits: Partial<Record<SubjectKey, string[]>> = {};
const leftOut: Partial<Record<SubjectKey, string[]>> = {};
const decided: Partial<Record<SubjectKey, Line[]>> = {};
const proposals = parseProposalIds(await asOp.call("list_supersession_proposals", { limit: 200 }));
const hitsOf = (reply: string): Hit[] => (/^No thoughts found/.test(reply) ? [] : parseHits(reply));

/**
 * The eligible reader's search of one subject: the mode's page, and the ids it
 * judged and left out. Any disagreement between that reading and the reply's
 * own `leftOut` is a run fault, never a score.
 */
/** Reasons as one sorted string, `axis:state=count`, whether given one a thought (revalidate) or counted (the reply). */
const reasonTally = (rs: { axis: string; state: string; count?: number }[]): string => {
  const m = new Map<string, number>();
  for (const r of rs) m.set(`${r.axis}:${r.state}`, (m.get(`${r.axis}:${r.state}`) ?? 0) + (r.count ?? 1));
  return [...m].map(([k, n]) => `${k}=${n}`).sort().join(",");
};

async function eligibleSearch(k: SubjectKey): Promise<{ page: Hit[]; left: string[] }> {
  const r = await asOp.result("search_thoughts", { query: SUBJECTS[k], limit: READER_K, eligible: true });
  if (r.isError) throw new Error(`the eligible search of ${k} refused: ${r.text}`);
  const counted = r.sc?.leftOut as { read: number; kept: number; total: number; reasons: { axis: string; state: string; count: number }[] } | undefined;
  if (!counted || ![counted.read, counted.kept, counted.total].every((n) => typeof n === "number")) throw new Error(`the eligible search of ${k} gave no leftOut: ${JSON.stringify(r.sc)?.slice(0, 300)}`);
  const page = hitsOf(r.text);
  // The same search unfiltered, at the window's own size: the rows the mode judged, in their order.
  const window = hitsOf(await asOp.call("search_thoughts", { query: SUBJECTS[k], limit: ELIGIBLE_WINDOW })).map((h) => h.id);
  const v = window.length ? await asOp.result("revalidate", { thoughts: window.map((id) => ({ id })) }) : { isError: false, text: "", sc: { thoughts: [] } };
  if (v.isError) throw new Error(`revalidate of ${k}'s window refused: ${v.text}`);
  const verdicts = (v.sc?.thoughts ?? []) as { id: string; eligible: boolean; reasons?: { axis: string; state: string }[] }[];
  const fit = new Map(verdicts.map((t) => [t.id.toLowerCase(), t.eligible === true]));
  const left = window.filter((id) => fit.get(id) === false);
  const fitIds = window.filter((id) => fit.get(id) === true);
  const firstFit = fitIds.slice(0, READER_K);
  const problems = [
    window.length !== counted.read ? `the window holds ${window.length} rows, the reply read ${counted.read}` : "",
    window.some((id) => !fit.has(id)) ? "revalidate did not answer every row of the window" : "",
    left.length !== counted.total ? `${left.length} of the window are unfit, the reply left out ${counted.total}` : "",
    fitIds.length !== counted.kept ? `${fitIds.length} of the window are fit, the reply kept ${counted.kept}` : "",
    // Review pass 2: the reasons too, a thought with two counted under each, as the reply counts them.
    reasonTally(verdicts.filter((t) => fit.get(t.id.toLowerCase()) === false).flatMap((t) => t.reasons ?? [])) !== reasonTally(counted.reasons ?? [])
      ? `the unfit's reasons are ${reasonTally(verdicts.filter((t) => fit.get(t.id.toLowerCase()) === false).flatMap((t) => t.reasons ?? []))}, the reply's ${reasonTally(counted.reasons ?? [])}` : "",
    page.map((h) => h.id).join() !== firstFit.join() ? `the page (${page.map((h) => h.id).join()}) is not the window's first fit (${firstFit.join()})` : "",
  ].filter(Boolean);
  if (problems.length) throw new Error(`the eligible search of ${k}: ${problems.join("; ")}`);
  return { page, left };
}

// Every search first, every deliverable after: a deliverable is a thought too,
// and one captured early would be a hit for the next deliverable's subjects.
for (const spec of DELIVERABLES) {
  for (const k of spec.subjects) {
    if (READER === "eligible") {
      const { page, left } = await eligibleSearch(k);
      hits[k] = page.map((h) => h.id);
      leftOut[k] = left;
      decided[k] = decide(page, proposals, READER);
      continue;
    }
    const parsed = hitsOf(await asOp.call("search_thoughts", { query: SUBJECTS[k], limit: READER_K }));
    hits[k] = parsed.map((h) => h.id);
    decided[k] = decide(parsed, proposals, READER);
  }
}

const deliverables: DeliverableObservation[] = [];
for (const spec of DELIVERABLES) {
  const lines = spec.subjects.flatMap((k) => (decided[k] ?? []).map((l) => ({ ...l, subject: k })));
  const content = renderDeliverable(spec, decided);
  const derived = [...new Set(lines.map((l) => l.id))];
  // The deliverable, in the reduced form: a capture whose derived_from names
  // its sources. SMD-1715's capture_deliverable replaces this call; SMD-1733's
  // cites argument, or 042's facets, replace the read-back below — the scorer
  // keeps taking a list of source ids.
  const reply = await asOp.call("capture_thought", { content, derived_from: derived, source: "write-path-eval" });
  const thoughtId = parseCapturedId(reply);
  const [row] = (await sql`SELECT derived_from, length(content)::int AS chars FROM thoughts WHERE id = ${thoughtId}::uuid`) as { derived_from: string[] | null; chars: number }[];
  deliverables.push({ title: spec.title, subjects: spec.subjects, lines, thoughtId, derivedFrom: row?.derived_from ?? [], chars: row?.chars ?? content.length });
}

const [{ pending }] = (await sql`SELECT count(*)::int AS pending FROM supersession_proposals WHERE status = 'pending'`) as { pending: number }[];

const observation: Observation = {
  arm: ARM, reader: READER, idOf, ...(ARM === "+grounding" ? { refused } : {}), hits, ...(READER === "eligible" ? { leftOut } : {}), deliverables,
  pendingProposals: Number(pending), extracted, ms: Date.now() - t0,
};
console.log(`RESULT ${JSON.stringify(observation)}`);
console.error(`SUMMARY ${ARM} / ${READER}: ${embedCalls} embedding calls, ${chatCalls} chat calls, ${extracted} thoughts extracted, ${pending} pending proposals, ${Date.now() - t0} ms`);

await sql.close();
server.stop(true);
provider.stop(true);
process.exit(0);

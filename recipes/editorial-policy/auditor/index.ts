// Weekly drift + contradiction auditor for Daemonic Brain.
//
// What it does (per editorial-policy.md R8.3, R10.5):
//   1. Reads the last N days of thoughts through the brain's REST core (list_thoughts).
//   2. Reads the last 4 audit reports this auditor's key wrote, for longitudinal context.
//   3. Calls OpenRouter with a policy-aware prompt that returns structured JSON.
//   4. Stores the findings as a new thought through the REST core (capture_thought,
//      metadata.kind=audit_report), append-only.
//   5. Posts a Slack-mrkdwn summary to the digest channel ONLY if any
//      severity:critical findings exist (low-noise channel discipline).
//
// Required env:
//   BRAIN_URL — the brain's REST core: https://<brain-host>/api through the stack's proxy
//   BRAIN_KEY — a brain access key, write-scoped to store a report (a read-scoped one
//     can dry_run only; a capture-scoped one not even that, since it can't list the window)
//   OPENROUTER_API_KEY
//   SLACK_BOT_TOKEN, SLACK_CAPTURE_CHANNEL (or SLACK_DIGEST_CHANNEL to override)
//   AUDITOR_ACCESS_KEYS (name:scope:sha256 entries — see the README; the older
//     single AUDITOR_ACCESS_KEY still works). A read-scoped key may dry_run only.
//   POLICY_VERSION (optional; defaults to "1.3", bump when editorial-policy.md changes)
//   AUDITOR_CORPUS_MAX (optional; the most thoughts one audit keeps, the newest, default 1000:
//     about what a 128k-token model holds at 300 characters a thought)
//
// Schedule: see schedule.sql in this recipe folder.

// ob1-fork (SMD-3320 PR 3): a client of the brain's REST core through rest-client, where it
// queried Postgres through the SQL shim (retired with SMD-3216) and stored its report with the
// database's upsert_thought. The report is captured as the brain key's own thought (its
// actor, its trust declared `agent`), embedded and tagged like any capture; its kind is
// metadata.kind, since metadata.type is the extractor's (SMD-4769). Its earlier reports are
// the key's own thoughts of that kind, so another key's thought claiming the kind is audited,
// not skipped, and is no prior report. server-portable/test-rest-sql.ts [34] drives it.
// ob1-fork (SMD-1455): access keys go through ../_shared/auth.ts — the core server's
// server-portable/auth.ts, copied — named, scoped, hashed entries in AUDITOR_ACCESS_KEYS
// (the older single AUDITOR_ACCESS_KEY still works, compared by digest), and a read-scoped
// key may only dry_run. FORK.md change 67; integrations/test-auth.ts exercises it.
import { createRestClient, type Answer } from "../../../rest-client/index.ts";
import { authenticateRequest, canWrite, listenOn } from "../_shared/auth.ts";

// ── Env ──────────────────────────────────────────────────────────────────
// BRAIN_URL and BRAIN_KEY are read at each run (brain()), so a run with them unset answers why.
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY!;
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN!;
const SLACK_CAPTURE_CHANNEL = process.env.SLACK_CAPTURE_CHANNEL!;
const SLACK_DIGEST_CHANNEL =
  process.env.SLACK_DIGEST_CHANNEL ?? SLACK_CAPTURE_CHANNEL;

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
/** The Referer OpenRouter's app attribution reads: fixed, as atomizer, lint-sweep and provenance-chains send it.
 * It was SUPABASE_URL until SMD-3875, which was the Postgres connection string, password and all. */
const OPENROUTER_REFERER = "https://github.com/NateBJones-Projects/OB1";
const POLICY_VERSION = process.env.POLICY_VERSION ?? "1.3"; // bump when docs/editorial-policy.md changes

// Types EXCLUDED from the audit corpus, by metadata.type or type_raw (an import's own word).
// This auditor's own reports are excluded by isOwnReport, below; a report from before the port
// carries metadata.type audit_report, which no capture can set since SMD-4769.
// Note: briefings and summaries ARE included — drift in synthesis outputs is
// a high-value failure mode the auditor specifically watches for (R3 + drift
// category). The auditor is the one synthesis layer that DOES audit other
// syntheses, in contrast to R2.2 which forbids briefings from re-summarising
// briefings.
const EXCLUDED_TYPES = new Set([
  "audit_report",      // don't recursively audit audits — previous_audits chain handles this (R8.3)
  "connection_digest", // synthesis output — auditor doesn't audit other syntheses' digests
  "fragment",          // R5.2 — fragments are noise by definition, surfacing them as findings would be repetitive
  "dossier",           // R2.1 read-only; out of scope until wiki layer ships
]);

/** The most thoughts one audit keeps, the newest (AUDITOR_CORPUS_MAX, read at each run): what the model's context
 * holds. A window past it is audited in part, and the report says from when (review pass 1: 20,000, read oldest
 * first, overflowed the default model's context and would have dropped the newest). */
const corpusMax = () => {
  const n = Number(process.env.AUDITOR_CORPUS_MAX ?? 1000);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 100_000) : 1000;
};
/** How many pages of 1,000 one audit reads at most, the thoughts it leaves out included: a day of imported fragments
 * is read past. */
const CORPUS_PAGES_MAX = 50;
/** How far back this key's earlier reports are looked for, in days: a weekly audit has four within 28. */
const PRIOR_WINDOW_DAYS = 365;
/** The most findings a report keeps, the most severe first; and the most bytes its metadata may be as JSON —
 * capture_thought's bound on a caller's metadata (SMD-4769), past which a capture is refused `too_large`. */
const FINDINGS_MAX = 40;
const METADATA_BYTES_MAX = 32_768;

// ── The brain's REST core ────────────────────────────────────────────────
/** The brain's REST core as this run reaches it, and the key it calls with: refused (thrown) when either is unset, or
 * BRAIN_URL is no usable URL. */
function brain(): { call: (name: string, input: Record<string, unknown>) => Promise<Answer> } {
  const url = process.env.BRAIN_URL ?? "";
  const key = process.env.BRAIN_KEY ?? "";
  if (!url || !key) throw new Error("BRAIN_URL and BRAIN_KEY must be set: the brain's REST core, and a key for it");
  // createRestClient's own refusal quotes the URL, a key in its query included: said here without it (review pass 1).
  let rest: ReturnType<typeof createRestClient>;
  try {
    rest = createRestClient({ baseUrl: url, timeoutMs: 120_000 });
  } catch {
    throw new Error("BRAIN_URL is not a usable URL (not shown): an http or https origin, or an origin and a path, with no query, fragment or credentials");
  }
  return {
    call: async (name, input) => {
      try {
        return await rest.call(name as never, input as never, { key });
      } catch (e) {
        throw unanswered(`${name}: the brain's REST core at BRAIN_URL (not shown) did not answer (${(e as Error).name})`);
      }
    },
  };
}
type Brain = ReturnType<typeof brain>;

/**
 * An error after which a capture may or may not have landed: no answer (the core away, refused, the timeout), or an
 * answer that is not the core's refusal (its fault, a gateway's, one with no id). Marked on the error and read by
 * mayHaveLanded (review pass 3: one long-lived process read every unanswered store as refused under the `instanceof`
 * check this replaces, for no cause found).
 */
const unanswered = (message: string) => Object.assign(new Error(message), { mayHaveLanded: true });
const mayHaveLanded = (e: unknown) => typeof e === "object" && e !== null && (e as { mayHaveLanded?: unknown }).mayHaveLanded === true;

/** An answer's words for an error, a refusal's or not: its status, code, problem and reason, never a key. */
const refused = (what: string, a: Answer) => {
  const b = (a.body ?? {}) as { code?: unknown; problem?: unknown; reason?: unknown };
  const why = [b.problem, b.reason].filter((x): x is string => typeof x === "string").join("; ");
  return new Error(`${what}: HTTP ${a.status}${typeof b.code === "string" ? ` ${b.code}` : ""}${why ? ` (${why})` : ""}`);
};

/**
 * The core's fault codes, as its telemetry counts them (FAILED, STORE_UNAVAILABLE): a throw anywhere in the capture,
 * a commit whose answer was lost included, so the report may have landed. EMBEDDING_PROVIDER_ERROR, a fault there too,
 * refuses before the write, so it is no maybe here.
 */
const FAULT_CODES = new Set(["FAILED", "STORE_UNAVAILABLE"]);

// ── Types ────────────────────────────────────────────────────────────────
interface Thought {
  id: string;
  content: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

/** An earlier report of this key's: a thought as list_thoughts answers it, like the corpus's. */
type PriorAudit = Thought;

type Severity = "critical" | "moderate" | "minor";
type Category =
  | "contradiction"
  | "drift"
  | "staleness"
  | "gap"
  | "confidence_trap";

interface Finding {
  severity: Severity;
  category: Category;
  rule_violated: string | null; // e.g. "R3.3"
  thought_ids: string[];
  description: string;
  suggested_remediation: string;
}

interface AuditResult {
  audit_window: { start: string; end: string; thought_count: number };
  /** When the window held more than the audit reads: the oldest thought it read, the newest read back to it. */
  read_from: string | null;
  previous_audit_id: string | null;
  policy_version: string;
  findings: Finding[];
  slack_summary: string; // mrkdwn; only surfaced when critical findings exist
  baseline_note: string | null; // first-run context message
}

// ── Data fetching ────────────────────────────────────────────────────────
/** The key this run calls with: its name, whose thoughts its own reports are, and its scope. */
async function whoAmI(b: Brain): Promise<{ name: string; scope: string }> {
  const a = await b.call("whoami", {});
  const { name, scope } = (a.body ?? {}) as { name?: unknown; scope?: unknown };
  if (!a.ok || typeof name !== "string") throw refused("whoami", a);
  return { name, scope: typeof scope === "string" ? scope : "unknown" };
}

/** A report this auditor's key wrote: kind audit_report, written through the key of this name. */
const isOwnReport = (t: Thought, me: string) => t.metadata?.kind === "audit_report" && t.metadata?.actor_name === me;

/** A thought the audit leaves out: this auditor's own reports, and the types it does not audit. */
function leftOut(t: Thought, me: string): boolean {
  if (isOwnReport(t, me)) return true;
  const m = t.metadata ?? {};
  const word = (k: string) => (typeof m[k] === "string" ? (m[k] as string) : "");
  return EXCLUDED_TYPES.has(word("type")) || EXCLUDED_TYPES.has(word("type_raw"));
}

/** list_thoughts' pages under `input`, at most `pages` of them, or until `enough`; `whole` true only when the last
 * page was read (no cursor left). */
async function listPages(b: Brain, input: Record<string, unknown>, pages: number, enough?: (got: Thought[]) => boolean): Promise<{ thoughts: Thought[]; whole: boolean }> {
  const thoughts: Thought[] = [];
  let after: string | null = null;
  for (let i = 0; i < pages; i++) {
    const a = await b.call("list_thoughts", { ...input, ...(after ? { after } : {}) });
    if (!a.ok) throw refused("list_thoughts", a);
    const page = a.body as { thoughts?: Thought[]; cursor?: string | null };
    thoughts.push(...(page.thoughts ?? []));
    after = page.cursor ?? null;
    if (!after) return { thoughts, whole: true };
    if (enough?.(thoughts)) return { thoughts, whole: false };
  }
  return { thoughts, whole: false };
}

/**
 * The window's newest `corpusMax()` thoughts the audit keeps, oldest first for the prompt; `readFrom` the oldest
 * thought read when the window held more than it audits (review pass 2: the cap counted the thoughts left out, so a
 * thousand fresh fragments emptied the audit).
 */
async function fetchAuditCorpus(b: Brain, days: number, me: string): Promise<{ corpus: Thought[]; readFrom: string | null; read: number; pagesRanOut: boolean }> {
  const max = corpusMax();
  const kept = (got: Thought[]) => got.filter((t) => !leftOut(t, me));
  const { thoughts, whole } = await listPages(b, { days, sort: "newest", limit: 1000 }, CORPUS_PAGES_MAX, (got) => kept(got).length >= max);
  const keep = kept(thoughts);
  const corpus = keep.slice(0, max);
  const cut = !whole || keep.length > max;
  // The oldest thought audited, or, with none kept, the oldest read.
  const oldest = corpus.at(-1) ?? thoughts.at(-1);
  // CORPUS_PAGES_MAX, not the cap, ended a read that kept fewer than the cap (review pass 3: the log blamed the cap).
  return { corpus: [...corpus].reverse(), readFrom: cut ? (oldest?.created_at ?? null) : null, read: thoughts.length, pagesRanOut: !whole && keep.length < max };
}

/** This key's last `limit` reports, the newest first: its own thoughts of kind audit_report (list_thoughts' actor filter). */
async function fetchPriorAudits(b: Brain, limit: number, me: string): Promise<{ reports: PriorAudit[]; read: number; whole: boolean }> {
  const own = (got: Thought[]) => got.filter((t) => isOwnReport(t, me));
  const { thoughts, whole } = await listPages(b, { actor: me, days: PRIOR_WINDOW_DAYS, sort: "newest", limit: 100 }, 10, (got) => own(got).length >= limit);
  const found = own(thoughts).slice(0, limit);
  // A key that writes much else (a shared key) can push its last report past this read: said, not silent (review pass 1).
  if (!whole && found.length < limit) console.warn(`auditor found ${found.length} of ${limit} earlier reports among its key's ${thoughts.length} newest thoughts; a key of the auditor's own keeps the chain`);
  return { reports: found, read: thoughts.length, whole };
}

// ── Prompt construction ──────────────────────────────────────────────────
function buildSystemPrompt(): string {
  return `Follow Daemonic Brain Editorial Policy v${POLICY_VERSION}. You are the operator's brain auditor.

Your job: scan the supplied corpus of recent thoughts plus the last few audit reports, and produce a STRUCTURED JSON audit report.

You are skeptical by default. Confident prose is a signal to look harder, not a signal that things are correct. But you NEVER flag something unless you can tie it to a specific numbered rule or a concrete contradiction between thought_ids you can name.

Failure modes to detect (exhaustive list — do not invent new categories):
- "contradiction" — two thoughts disagree on a fact, decision, date, or status. Surface both, do NOT resolve. (R6.1, R6.2)
- "drift" — a synthesis output (or a captured thought that paraphrases earlier captures) deviates from the literal source. Compare against R3.1, R3.2, R3.3.
- "staleness" — a task/reference/observation references time-sensitive info ("currently", "by next week") with timestamps now stale.
- "gap" — a topic appears repeatedly but lacks a coherent compiled view; a connection is implied across multiple thoughts but never made explicit.
- "confidence_trap" — a passage reads with high confidence yet has weak provenance. Cite or skip (R3.4).

Severity rubric (strict — calibrated to a personal brain that doesn't want noise):
- "critical" — ACTIVELY wrong information that the operator would act on this week, OR a contradiction between two thoughts on a fact that matters to a current open commitment. Stale dates and historical context are NEVER critical — they're just history. A task that referenced "by Friday" three weeks ago is not critical, it's at most moderate.
- "moderate" — a contradiction, drift, or gap that distorts current retrieval. Includes: stale references that might still be queried; missing compiled views over recurring topics; inflated metadata on thin captures.
- "minor" — stylistic policy violation that's annoying but harmless. Inflated topics on a single capture; placeholder language; minor R4.x violations.

Default to a LOWER severity when uncertain. Inflating severity is itself a violation of R4 (anti-inflation).

Drift category requires specific evidence:
- A "drift" finding must cite VERBATIM TEXT from a synthesis output (briefing, summary) and the SOURCE thought_id whose claim it distorted.
- "Two summaries focused on different topics" is NOT drift — it's the summaries correctly reflecting different weeks. Do NOT flag this.
- Drift is when a synthesis says X about source Y, but Y doesn't say X. Cite the specific phrase that misrepresents source.

UUID discipline:
- thought_ids in findings MUST be copied VERBATIM from the [id=...] tags in the corpus. Never reformat, abbreviate, or guess. UUIDs are 36 characters with four hyphens.
- If you're unsure about an id, omit the finding rather than guessing.

False-positive guardrail (strict):
- If a finding cannot be tied to a specific numbered rule (R3.x, R4.x, R6.x, R7.x) OR a concrete pair of conflicting thought_ids with verifiable conflicting claims, do NOT include it.
- An empty findings array is the correct answer when nothing meaningful is wrong. The auditor that flags noise is worse than the auditor that flags nothing.
- Do not re-flag findings from previous audit reports unless the underlying issue persists in the current corpus.
- Do not flag captures as drift just because they sound polished. Compile cite-evidence first.
- Do not flag inflation patterns that the extractor's R5.2 fragment classification has already captured (don't re-flag fragments).

Output format (return ONE JSON object, no preamble, no commentary):
{
  "findings": [
    {
      "severity": "critical" | "moderate" | "minor",
      "category": "contradiction" | "drift" | "staleness" | "gap" | "confidence_trap",
      "rule_violated": "R3.3" | "R6.1" | ... | null,
      "thought_ids": ["uuid", ...],
      "description": "1-2 sentence factual statement of the issue. No editorializing.",
      "suggested_remediation": "Concrete action: delete X, add edge Y between A and B, mark Z superseded, etc."
    }
  ],
  "slack_summary": "Slack mrkdwn string. Only used if any finding is severity=critical. If no critical findings, set to empty string."
}

Slack summary format (used ONLY when at least one critical finding exists):
*:mag: Brain audit — {N critical, M moderate, K minor}*
• {one bullet per CRITICAL finding only — max 5. Format: "[Rxxx] {category}: {1-line description}". If rule_violated is null, use the category in brackets like "[contradiction]".}
_See audit_report for full findings._

Do NOT include moderate or minor findings in the Slack summary. They live in the stored audit_report, not in Slack. Slack discipline matters — the operator only wants to be paged on Critical.

If there are zero critical findings, slack_summary MUST be the empty string "". The function will not post anything to Slack in that case.

Few-shot anchors:

INPUT (excerpt, illustrative):
[id=t1, 2026-04-15] "9 Mile feasibility timeline is 12 weeks per engineering."
[id=t2, 2026-04-22] "Promised client we'd deliver 9 Mile feasibility in 8 weeks."
OUTPUT:
{
  "findings": [{
    "severity": "critical",
    "category": "contradiction",
    "rule_violated": "R6.1",
    "thought_ids": ["t1", "t2"],
    "description": "9 Mile feasibility timeline disagreement: engineering 12 weeks vs. client commitment 8 weeks.",
    "suggested_remediation": "Add thought_edges row (t1, t2, relation='contradicts'). Surface the gap to the operator for resolution."
  }],
  "slack_summary": "*:mag: Brain audit — 1 critical, 0 moderate, 0 minor*\\n• [R6.1] 9 Mile feasibility timeline contradiction (engineering 12wk vs client commitment 8wk)\\n_See full audit_report for moderate/minor findings._"
}

INPUT (excerpt):
[id=t3, 2026-05-06] "Plain text capture test"  metadata.topics=["test","capture"]
OUTPUT:
{
  "findings": [{
    "severity": "minor",
    "category": "drift",
    "rule_violated": "R4.1",
    "thought_ids": ["t3"],
    "description": "Topic 'test' is generic placeholder on a thin/test capture. Per R5.2 should have been classified type=fragment with empty topics.",
    "suggested_remediation": "Reclassify as type=fragment or delete via delete_thoughts(type='fragment')."
  }],
  "slack_summary": ""
}

INPUT: corpus is small or unremarkable.
OUTPUT: { "findings": [], "slack_summary": "" }`;
}

function buildUserMessage(
  corpus: Thought[],
  priorAudits: PriorAudit[],
  windowDays: number,
): string {
  const corpusBlock = corpus
    .map((t) => {
      const meta = t.metadata as Record<string, unknown> | null;
      const type = String(meta?.type ?? "unknown");
      const topics = Array.isArray(meta?.topics) ? (meta!.topics as string[]) : [];
      const people = Array.isArray(meta?.people) ? (meta!.people as string[]) : [];
      const confidence = String(meta?.confidence ?? "");
      const tags = [
        `type=${type}`,
        topics.length ? `topics=[${topics.join(", ")}]` : "",
        people.length ? `people=[${people.join(", ")}]` : "",
        confidence ? `confidence=${confidence}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      // Truncate content to keep prompt bounded.
      const snippet = (t.content ?? "").slice(0, 300).replace(/\s+/g, " ");
      return `[id=${t.id}, ${t.created_at}, ${tags}]\n${snippet}`;
    })
    .join("\n\n");

  const priorBlock = priorAudits.length
    ? priorAudits
        .map((a) => {
          const c = (a.content ?? "").slice(0, 1500).replace(/\s+/g, " ");
          return `[prior_audit id=${a.id}, ${a.created_at}]\n${c}`;
        })
        .join("\n\n")
    : "(no prior audit reports — this is the baseline run)";

  return `Audit window: last ${windowDays} days
Corpus size: ${corpus.length} thoughts (excluding fragments, digests, dossiers, and this auditor's own earlier reports)

# Recent thoughts (chronological)
${corpusBlock || "(empty corpus)"}

# Last few audit reports (for longitudinal context — do not re-flag resolved issues)
${priorBlock}

Produce the structured audit JSON now.`;
}

// ── LLM call ─────────────────────────────────────────────────────────────
/** A model's text as the brain stores it: no NUL, and a lone surrogate made U+FFFD — a capture refuses both (bad_text). */
const storable = (s: string) => s.replace(/\u0000/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");

async function callAuditor(
  systemPrompt: string,
  userMessage: string,
  corpusIds: ReadonlySet<string>,
): Promise<{ findings: Finding[]; slack_summary: string }> {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": OPENROUTER_REFERER,
      "X-Title": "Daemonic Brain Auditor",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      temperature: 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`OpenRouter error ${r.status}: ${body.slice(0, 500)}`);
  }
  const d = await r.json();
  const text = d?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("OpenRouter returned empty content");
  }

  // Some models (e.g. Anthropic claude-haiku-4-5 via OpenRouter — the stricter
  // reasoner this recipe recommends in Troubleshooting) wrap JSON in a ```json
  // fence even when response_format=json_object is requested. Strip it before
  // parse so the model swap doesn't break the parser.
  let jsonText = text.trim();
  if (jsonText.startsWith("```")) {
    jsonText = jsonText
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    throw new Error(`Auditor returned non-JSON: ${(e as Error).message}`);
  }

  const obj = parsed as Record<string, unknown>;
  const findings = Array.isArray(obj.findings) ? (obj.findings as Finding[]) : [];
  const slack_summary =
    typeof obj.slack_summary === "string" ? storable(obj.slack_summary) : "";

  // Light validation pass — drop malformed findings rather than fail the whole audit.
  const VALID_SEVERITIES: Severity[] = ["critical", "moderate", "minor"];
  const VALID_CATEGORIES: Category[] = [
    "contradiction",
    "drift",
    "staleness",
    "gap",
    "confidence_trap",
  ];
  // UUID v4-ish regex (any RFC 4122 UUID — we don't gate on version).
  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const cleaned: Finding[] = [];
  let droppedForBadUuid = 0;
  let droppedForNoEvidence = 0;
  for (const f of findings) {
    if (!f || typeof f !== "object") continue;
    if (!VALID_SEVERITIES.includes(f.severity)) continue;
    if (!VALID_CATEGORIES.includes(f.category)) continue;
    if (!Array.isArray(f.thought_ids)) continue;
    if (typeof f.description !== "string" || !f.description.trim()) continue;
    if (
      typeof f.suggested_remediation !== "string" ||
      !f.suggested_remediation.trim()
    ) {
      continue;
    }

    // Filter thought_ids to well-formed UUIDs of thoughts in the corpus, lower case and each once. The LLM
    // occasionally truncates or hallucinates IDs, or names a prior report's; bad IDs break the suggested_remediation.
    const validIds = [...new Set(f.thought_ids.filter(
      (x: unknown): x is string => typeof x === "string" && UUID_RE.test(x) && corpusIds.has(x.toLowerCase()),
    ).map((x) => x.toLowerCase()))];
    const hadIds = f.thought_ids.length > 0;
    if (hadIds && validIds.length === 0) {
      droppedForBadUuid++;
      continue;
    }

    const ruleClean = (typeof f.rule_violated === "string" && storable(f.rule_violated).trim()) || null;

    // False-positive guardrail enforced server-side too: a finding without
    // EITHER a rule citation OR concrete thought_ids is noise. Drop it.
    if (!ruleClean && validIds.length === 0) {
      droppedForNoEvidence++;
      continue;
    }

    cleaned.push({
      severity: f.severity,
      category: f.category,
      rule_violated: ruleClean,
      thought_ids: validIds,
      description: storable(f.description).trim(),
      suggested_remediation: storable(f.suggested_remediation).trim(),
    });
  }

  if (droppedForBadUuid > 0 || droppedForNoEvidence > 0) {
    console.warn(
      `auditor dropped findings: ${droppedForBadUuid} bad uuid, ${droppedForNoEvidence} no evidence`,
    );
  }
  // The most severe first, at most FINDINGS_MAX: nothing else bounds what the model returns.
  const rank: Record<Severity, number> = { critical: 0, moderate: 1, minor: 2 };
  const kept = cleaned.sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, FINDINGS_MAX);
  if (kept.length < cleaned.length) console.warn(`auditor kept the ${FINDINGS_MAX} most severe of ${cleaned.length} findings`);
  return { findings: kept, slack_summary };
}

// ── Storage ──────────────────────────────────────────────────────────────
function buildAuditContent(result: AuditResult): string {
  // Markdown-ish summary stored as the thought's content.
  // The structured findings live in metadata; the content is human-scannable.
  const lines: string[] = [];
  lines.push(
    `*:mag: Brain audit — ${result.findings.length} finding${
      result.findings.length === 1 ? "" : "s"
    }*`,
  );
  lines.push(
    `Window: ${result.audit_window.start} → ${result.audit_window.end} (${result.audit_window.thought_count} thoughts)`,
  );
  lines.push(`Policy: v${result.policy_version}`);
  if (result.read_from && result.audit_window.thought_count > 0) lines.push(`Read in part: the window's newest ${result.audit_window.thought_count} thoughts, back to ${result.read_from}`);
  if (result.previous_audit_id) {
    lines.push(`Previous audit: ${result.previous_audit_id}`);
  }
  if (result.baseline_note) {
    lines.push(`_${result.baseline_note}_`);
  }
  lines.push("");

  const bySeverity: Record<Severity, Finding[]> = {
    critical: [],
    moderate: [],
    minor: [],
  };
  for (const f of result.findings) bySeverity[f.severity].push(f);

  for (const sev of ["critical", "moderate", "minor"] as Severity[]) {
    const list = bySeverity[sev];
    if (!list.length) continue;
    const icon = sev === "critical" ? ":red_circle:" : sev === "moderate" ? ":large_yellow_circle:" : ":large_green_circle:";
    lines.push(`${icon} *${sev}* (${list.length})`);
    for (const f of list) {
      const rule = f.rule_violated ? `[${f.rule_violated}] ` : "";
      const ids = f.thought_ids.length
        ? ` (refs: ${f.thought_ids.slice(0, 5).join(", ")})`
        : "";
      lines.push(`• ${rule}${f.category}: ${f.description}${ids}`);
      lines.push(`  _Remediation:_ ${f.suggested_remediation}`);
    }
    lines.push("");
  }

  if (result.findings.length === 0) {
    lines.push(result.read_from ? "_No findings in the thoughts audited. The window's older thoughts were not audited this run._" : "_No findings. Brain looks clean for this window._");
  }

  return lines.join("\n").trim();
}

/** The report's metadata: the counts over every finding, the findings themselves within METADATA_BYTES_MAX — the
 * minor dropped first, then the moderate, then the critical — with `findings_omitted` saying how many went. The text
 * keeps them all. */
function reportMetadata(result: AuditResult): Record<string, unknown> {
  const count = (s: Severity) => result.findings.filter((f) => f.severity === s).length;
  const base = {
    kind: "audit_report",
    generator: "auditor",
    policy_version: result.policy_version,
    generated_at: new Date().toISOString(),
    audit_window_start: result.audit_window.start,
    audit_window_end: result.audit_window.end,
    audit_thought_count: result.audit_window.thought_count,
    ...(result.read_from ? { audit_read_from: result.read_from } : {}),
    previous_audit_id: result.previous_audit_id,
    finding_count: result.findings.length,
    critical_count: count("critical"),
    moderate_count: count("moderate"),
    minor_count: count("minor"),
  };
  // Most severe first (callAuditor's order), so dropping from the end drops the minor first.
  const findings = [...result.findings];
  const sized = () => ({ ...base, findings, ...(findings.length < result.findings.length ? { findings_omitted: result.findings.length - findings.length } : {}) });
  while (findings.length && Buffer.byteLength(JSON.stringify(sized()), "utf8") > METADATA_BYTES_MAX) findings.pop();
  return sized();
}

async function storeAuditReport(b: Brain, result: AuditResult): Promise<string> {
  // Through the REST core's capture_thought (SMD-3320 PR 3): the report is the brain key's own thought, its
  // trust declared `agent` — a model's reading of the window (SMD-1724) — embedded and tagged as a capture is.
  // The window's timestamps are in the text, so two reports are two thoughts.
  const a = await b.call("capture_thought", { content: buildAuditContent(result), source: "auditor-function", trust: "agent", metadata: reportMetadata(result) });
  const id = (a.body as { id?: unknown } | null)?.id;
  if (a.ok && typeof id === "string") return id;
  // The core's refusal carries its code, on a 4xx or its own 501 or 503: that store did not happen. A fault's code
  // (review pass 4: a commit whose answer was lost came back STORE_UNAVAILABLE, the report stored), any other 5xx (a
  // gateway's 502 or 504) even with a code of its own, or an answer without an id says nothing of the store (review
  // pass 3: a report that landed behind a 502 was said not stored, and the rerun stored a second and paged again).
  const code = (a.body as { code?: unknown } | null)?.code;
  const refusal = typeof code === "string" && !FAULT_CODES.has(code) && (a.status < 500 || a.status === 501 || a.status === 503);
  if (!a.ok && refusal) throw refused("audit_report capture", a);
  throw unanswered(refused("audit_report capture", a).message);
}

// ── Slack ────────────────────────────────────────────────────────────────
async function postToSlack(channel: string, text: string): Promise<void> {
  const r = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({
      channel,
      text,
      unfurl_links: false,
      unfurl_media: false,
    }),
  });
  const d = await r.json();
  if (!d.ok) throw new Error(`Slack post failed: ${d.error}`);
}

// ── HTTP entrypoint ──────────────────────────────────────────────────────
const handler = async (req: Request): Promise<Response> => {
  try {
    // Named, scoped, hashed keys through the shared module (AUDITOR_ACCESS_KEYS;
    // the older single AUDITOR_ACCESS_KEY still works, compared by digest),
    // presented as ?key= — the schedule's form — x-brain-key, x-access-key or a
    // bearer token, and no other: an undocumented header is a rule nobody can learn.
    const keys = {
      MCP_ACCESS_KEYS: process.env.AUDITOR_ACCESS_KEYS,
      MCP_ACCESS_KEY: process.env.AUDITOR_ACCESS_KEY,
    };
    const principal = authenticateRequest(req, keys);
    if (!principal) {
      return new Response("unauthorized", { status: 401 });
    }

    // POST alone, and a body that is a JSON object or nothing: a GET, or a body with a typo, ran a real audit that stored
    // and paged until review pass 2.
    if (req.method !== "POST") return reply(405, { error: "POST only: the schedule's body, or none for the defaults" });
    const raw = await req.text();
    let body: Record<string, unknown> = {};
    if (raw.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return reply(400, { error: "the body must be a JSON object, or empty" });
      body = parsed as Record<string, unknown>;
    }
    // A key it doesn't know is refused: `{"dryRun": true}` ran a real audit (review pass 3).
    const unknown = Object.keys(body).filter((k) => !BODY_KEYS.includes(k));
    if (unknown.length) return reply(400, { error: `the body takes ${BODY_KEYS.join(", ")}; not ${unknown.slice(0, 5).map((k) => JSON.stringify(k.slice(0, 40))).join(", ")}` });
    // list_thoughts takes more than 0 and at most 365,000 days: refused here in the auditor's words (review pass 1).
    const days = body.days === undefined ? 30 : body.days;
    if (typeof days !== "number" || !Number.isFinite(days) || days <= 0 || days > 365_000) {
      return reply(400, { error: "days must be a number of days, more than 0 and at most 365000" });
    }
    for (const flag of ["post_to_slack", "dry_run"] as const) {
      if (body[flag] !== undefined && typeof body[flag] !== "boolean") return reply(400, { error: `${flag} must be true or false` });
    }
    if (body.prior_audit_count !== undefined && (typeof body.prior_audit_count !== "number" || !Number.isFinite(body.prior_audit_count))) {
      return reply(400, { error: "prior_audit_count must be a number" });
    }
    const postSlackFlag = body.post_to_slack !== false;
    const dryRun = body.dry_run === true;
    // An audit stores a report and may post to Slack. A read-scoped key may
    // preview — dry_run does neither — and nothing more.
    if (!canWrite(principal) && !dryRun) {
      return new Response("forbidden: this key is read-scoped; only dry_run is allowed", { status: 403 });
    }
    // At least one, as get_recent_audit_reports read (GREATEST(p_limit, 1)), and at most 20.
    const priorAuditCount = typeof body.prior_audit_count === "number" ? Math.min(20, Math.max(1, Math.floor(body.prior_audit_count))) : 4;

    const b = brain();
    const me = await whoAmI(b);
    // A brain key that cannot write would pay the model and page Slack, then fail the store, every run (review pass 2);
    // a capture key can't read the window at all, a dry run's included (review pass 3).
    if (me.scope === "capture") {
      return reply(500, { dry_run: dryRun, error: "BRAIN_KEY is capture-scoped: the audit reads the window through list_thoughts, which a capture key can't; it needs a write key" });
    }
    if (!dryRun && me.scope !== "write") {
      return reply(500, { dry_run: dryRun, error: `BRAIN_KEY is ${me.scope}-scoped: a real run stores its report through capture_thought, which needs a write key (with this key, only dry_run)` });
    }
    const { corpus, readFrom, read, pagesRanOut } = await fetchAuditCorpus(b, days, me.name);
    if (readFrom) console.warn(`auditor audits the window's newest ${corpus.length} thoughts, back to ${readFrom}; the older are not audited this run (${pagesRanOut ? `the read stops at ${CORPUS_PAGES_MAX * 1000} thoughts, those it leaves out included` : "AUDITOR_CORPUS_MAX"})`);
    const prior = await fetchPriorAudits(b, priorAuditCount, me.name);
    const priorAudits = prior.reports;
    // No earlier report is the first run only where the read was whole (review pass 3: a busy key's report said "First").
    const noPrior = prior.whole
      ? "First audit run — no prior audits to chain against. This becomes the baseline."
      : `No earlier report among this key's ${prior.read} newest thoughts: this report starts a new chain (a key of the auditor's own keeps it).`;

    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const now = new Date().toISOString();

    let result: AuditResult;
    if (corpus.length === 0) {
      // Empty window — produce an explicit baseline-style audit, the model not asked.
      result = {
        audit_window: { start: since, end: now, thought_count: 0 },
        read_from: readFrom,
        previous_audit_id: priorAudits[0]?.id ?? null,
        policy_version: POLICY_VERSION,
        findings: [],
        slack_summary: "",
        // A broken chain is said here too (review pass 4: only a report the model was asked for said it).
        baseline_note: (readFrom
          ? `Read ${read} thoughts, back to ${readFrom}, and kept none: each was of a kind the audit leaves out. The window's older thoughts were not read. Audit skipped LLM call.`
          : "No synthesizable thoughts in window. Audit skipped LLM call; storing empty report for time-series continuity (R8.3).")
          + (priorAudits.length === 0 && !prior.whole ? ` ${noPrior}` : ""),
      };
    } else {
      const { findings, slack_summary } = await callAuditor(buildSystemPrompt(), buildUserMessage(corpus, priorAudits, days), new Set(corpus.map((c) => c.id.toLowerCase())));
      result = {
        audit_window: { start: since, end: now, thought_count: corpus.length },
        read_from: readFrom,
        previous_audit_id: priorAudits[0]?.id ?? null,
        policy_version: POLICY_VERSION,
        findings,
        slack_summary,
        baseline_note: priorAudits.length === 0 ? noPrior : null,
      };
    }
    const count = (s: Severity) => result.findings.filter((f) => f.severity === s).length;
    const counts = {
      finding_count: result.findings.length,
      critical_count: count("critical"),
      moderate_count: count("moderate"),
      minor_count: count("minor"),
      ...(corpus.length === 0 ? { baseline: true } : {}),
      dry_run: dryRun,
    };
    // A boolean: the answer's posted_to_slack was the summary's text until SMD-3320 PR 3's suite read it.
    const shouldPostSlack = Boolean(postSlackFlag && !dryRun && counts.critical_count > 0 && result.slack_summary.trim());

    // The page first: the store is a capture, which the brain can refuse (its database away, a 503), and a critical
    // finding is paged whatever the store does (review pass 1). Each failure is said in the answer and the log, the other kept.
    let slackError: string | null = null;
    if (shouldPostSlack) {
      try {
        await postToSlack(SLACK_DIGEST_CHANNEL, result.slack_summary);
      } catch (e) {
        slackError = (e as Error).message;
        console.error(`auditor: ${slackError}`);
      }
    }
    const posted = shouldPostSlack && !slackError;
    let storedId: string | null = null;
    if (!dryRun) {
      try {
        storedId = await storeAuditReport(b, result);
      } catch (e) {
        console.error("auditor error:", e);
        // No answer, or an answer other than the core's refusal (its fault included), may have stored it: a rerun could
        // store a second.
        const fate = mayHaveLanded(e) ? "the report may not have been stored" : "the report was not stored";
        return reply(500, { ...counts, posted_to_slack: posted, error: `${(e as Error).message}: ${fate}`, ...(slackError ? { slack_error: slackError } : {}) });
      }
    }
    console.log(`auditor: ${dryRun ? "dry run" : `stored ${storedId}`}, ${counts.finding_count} findings (${counts.critical_count} critical), ${posted ? "paged Slack" : "no page"}${readFrom ? `, read back to ${readFrom}` : ""}`);
    if (slackError) return reply(500, { ...counts, stored_id: storedId, posted_to_slack: false, error: slackError });
    return reply(200, { ...counts, stored_id: storedId, posted_to_slack: posted });
  } catch (err) {
    console.error("auditor error:", err);
    return reply(500, { error: (err as Error).message });
  }
};

/** The keys a run's body takes: the schedule's four. */
const BODY_KEYS = ["days", "post_to_slack", "dry_run", "prior_audit_count"];

/** Every answer of the handler but the gate's: one shape, `ok` from the status, the counts where a run got that far. */
function reply(status: number, fields: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({ ok: status === 200, stored_id: null, posted_to_slack: false, ...fields }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

export default {
  port: Number(process.env.PORT || 8000),
  ...listenOn(process.env.OB1_LISTEN_HOST),
  fetch: handler,
};

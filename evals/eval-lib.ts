#!/usr/bin/env bun
/**
 * eval-lib.ts — lib.ts's batched embedding call, held by its requests (SMD-4311).
 *
 * Seven harnesses carried their own `embedMany` loop and had drifted in the
 * batch, the width check and the cut. They now call lib.ts's one, each passing
 * its own options. This check holds that call keyless: `fetch` is stubbed, and
 * each harness's call shape is asked against it. Every request's URL, method,
 * headers and body (the model, each batch's inputs after the cut and the
 * prompt, `dimensions`) is pinned, and so is what comes back: every vector, in
 * the order given, whatever order the provider answers each batch in. No model
 * and no credential.
 *
 * What it does not hold is each harness's own call: which options a harness
 * passes is a one-line call in a script that needs a database and a model to
 * run, and is held by review.
 *
 *   bun eval-lib.ts --self-check     # CI
 */

import type { EmbedManyOptions, Spec } from "./lib.ts";

// Set before lib.ts loads, and over any `.env` file (a variable already set wins, the
// empty string included, so lib.ts's loadEnv cannot fill a proxy back in): a provider at
// a port nothing answers and no proxy to carry a request there, so a request the stub
// missed cannot leave the machine; and a key no provider issued, so the check can see
// lib.ts send its header.
const DEAD_BASE = "http://127.0.0.1:9/v1";
const STUB_KEY = "stub-key-not-real";
for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) process.env[k] = "";
process.env.OB1_EVAL_BASE = DEAD_BASE;
process.env.OB1_EVAL_KEY = STUB_KEY;
const { applyPrompt, EVAL_BASE, EVAL_HEADERS, embedMany, parseSpec, toVector } = await import("./lib.ts");

type Body = { model: string; input: string[]; dimensions?: number };
type Sent = { url: string; method: string; headers: unknown; body: Body };
/** How the stub answers: the width of each vector by its place in its batch and its request (1-based), and a refusal at one request. */
type Answer = { width?: (place: number, call: number) => number; refuse?: { at: number; status: number; text: string } };

/** A vector that names the text it embeds: its length, then a hash of its code units, then zeros to `width`. */
function vectorOf(input: string, width: number): number[] {
  let sum = 0;
  for (let i = 0; i < input.length; i++) sum = (sum * 31 + input.charCodeAt(i)) % 1_000_003;
  return [input.length, sum, ...Array.from({ length: Math.max(0, width - 2) }, () => 0)];
}

/**
 * Run `fn` with `fetch` answering as `answer` says, and return what was sent.
 * A good answer lists a batch's vectors rotated, each with its index: the Nth
 * request's by N places (modulo its size), so neither the order given nor its
 * reverse, and not one fixed order a caller could undo without sorting by index.
 */
async function stubbed<T>(answer: Answer, fn: () => Promise<T>): Promise<{ sent: Sent[]; result: T | Error }> {
  const real = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    sent.push({ url: String(url), method: String(init?.method), headers: init?.headers, body });
    if (answer.refuse?.at === sent.length) return new Response(answer.refuse.text, { status: answer.refuse.status });
    const data = body.input.map((t, index) => ({ index, embedding: vectorOf(t, answer.width?.(index, sent.length) ?? 4) }));
    const by = sent.length % Math.max(1, data.length);
    return Response.json({ data: [...data.slice(by), ...data.slice(0, by)] });
  }) as typeof fetch;
  try {
    return { sent, result: await fn() };
  } catch (e) {
    return { sent, result: e as Error };
  } finally {
    globalThis.fetch = real;
  }
}

function selfCheck(): Promise<void> {
  let bad = 0, n = 0;
  const ok = (cond: boolean, what: string) => {
    n++;
    if (!cond) { bad++; console.error(`  FAIL ${what}`); }
  };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  /** `count` texts, among them an empty one, a duplicate, and spaces at the edges that must be sent as they are. */
  const texts = (count: number, at = "t") => {
    const ts = Array.from({ length: count }, (_, i) => (i === 3 ? "" : ` ${at}${i} ${"word ".repeat(i % 3)}`));
    if (count > 5) ts[5] = ts[4];
    return ts;
  };
  /** The inputs a call should send for `ts`: each cut, then prompted. */
  const inputs = (spec: Spec, ts: string[], isQuery: boolean, maxChars?: number) => ts.map((t) => applyPrompt(spec, maxChars === undefined ? t : t.slice(0, maxChars), isQuery));
  const QWEN = parseSpec("qwen3-embedding:4b@1024");

  /**
   * One call shape: `embedMany(spec, ts, opts)` against a good answer of `width`.
   * Holds every request (the provider's /embeddings, POST, lib.ts's headers,
   * the model, `dimensions` as the spec says, the batches' sizes, every input)
   * and the result (every text's vector, in the order given).
   */
  const shape = async (what: string, spec: Spec, ts: string[], opts: EmbedManyOptions, batches: number[], dims: number | undefined, width = 1024) => {
    const { sent, result } = await stubbed({ width: () => width }, () => embedMany(spec, ts, opts));
    const want = inputs(spec, ts, opts.isQuery, opts.maxChars);
    ok(same(sent.map((s) => s.body.input.length), batches), `${what}: batches of ${batches} (${sent.map((s) => s.body.input.length)})`);
    ok(sent.every((s) => s.url === `${EVAL_BASE}/embeddings` && s.method === "POST" && same(s.headers, EVAL_HEADERS)), `${what}: each batch is a POST to the provider's /embeddings with lib.ts's headers`);
    ok(sent.every((s) => s.body.model === spec.name && same(Object.keys(s.body), dims === undefined ? ["model", "input"] : ["model", "input", "dimensions"]) && s.body.dimensions === dims), `${what}: each batch names ${spec.name}${dims === undefined ? " and asks for no width" : ` and asks for ${dims}`}`);
    ok(same(sent.flatMap((s) => s.body.input), want), `${what}: each text is sent once, in order, cut and prompted`);
    ok(!(result instanceof Error) && same(result, want.map((t) => vectorOf(t, width))), `${what}: every vector comes back in the order given (${result instanceof Error ? result.message : "answered rotated"})`);
    return want;
  };

  return (async () => {
    // The provider and the key are the check's own, as set above.
    ok(EVAL_BASE === DEAD_BASE && same(EVAL_HEADERS, { "Content-Type": "application/json", Authorization: `Bearer ${STUB_KEY}` }), "lib.ts reads the check's provider and key, so the headers held below carry both");
    // The prompts are the server's table's: a query is not sent as typed and a document is (qwen3); gemma's are its own.
    ok(applyPrompt(QWEN, "q", true) !== "q" && applyPrompt(QWEN, "d", false) === "d", "qwen3's query is prompted and its document is not, as the cases below assume");

    // decompose-rerank.ts, query-decompose.ts: the spec's prompt, 32 to a request, no width check.
    await shape("decompose-rerank's queries", QWEN, texts(70), { isQuery: true }, [32, 32, 6], 1024);
    // eval-longmemeval.ts: OB1_EVAL_BATCH (5 here, then over 32) and the column's width, documents and queries.
    await shape("eval-longmemeval's documents at a batch of 5", QWEN, texts(11, "s"), { isQuery: false, batch: 5, expectDim: 1024 }, [5, 5, 1], 1024);
    await shape("eval-longmemeval's queries at a batch of 100", QWEN, texts(150, "s"), { isQuery: true, batch: 100, expectDim: 1024 }, [100, 50], 1024);
    // sweep-floor.ts and eval-quant.ts: queries, the width; eval-quant makes literals.
    {
      const want = await shape("sweep-floor's queries", QWEN, texts(4, "q"), { isQuery: true, batch: 32, expectDim: 1024 }, [4], 1024);
      const { result } = await stubbed({ width: () => 1024 }, () => embedMany(QWEN, texts(4, "q"), { isQuery: true, expectDim: 1024 }));
      ok(!(result instanceof Error) && same(result.map(toVector), want.map((t) => `[${vectorOf(t, 1024).join(",")}]`)), "eval-quant: toVector writes each vector as pgvector's literal");
    }
    // rerank-heldout.ts: documents and queries each cut to 8000 UTF-16 units BEFORE the prompt, an astral text among them.
    {
      const long = ["x".repeat(9000), `${"😀".repeat(4001)}tail`, "short", "z".repeat(8000)];
      const want = await shape("rerank-heldout's documents", QWEN, long, { isQuery: false, expectDim: 1024, maxChars: 8000 }, [4], 1024);
      ok(want[0].length === 8000 && want[1].length === 8000 && want[1].endsWith("😀") && want[2] === "short", "a document's cut counts UTF-16 units, as `slice` does, and leaves a short text whole");
      await shape("rerank-heldout's queries", QWEN, long, { isQuery: true, expectDim: 1024, maxChars: 8000 }, [4], 1024);
    }
    // rerank-spike.ts: the spec's own call, then the bi-encoder bare, cut to 6000, asked for no width.
    {
      await shape("rerank-spike's own queries", QWEN, texts(3, "r"), { isQuery: true }, [3], 1024);
      const BARE: Spec = { name: "bge-m3:latest", mode: "bare" };
      const docs = await shape("rerank-spike's bi-encoder documents", BARE, ["y".repeat(7000), " plain "], { isQuery: false, maxChars: 6000 }, [2], undefined);
      ok(same(docs, ["y".repeat(6000), " plain "]), "a bare spec sends the text as typed, cut, with no prompt");
      await shape("rerank-spike's bi-encoder queries", BARE, ["q".repeat(6500)], { isQuery: true, maxChars: 6000 }, [1], undefined);
    }
    // A gemma spec: its own prompts, its name without the flag, its width.
    {
      const GEMMA = parseSpec("embeddinggemma!gemma@768");
      const q = await shape("a gemma spec's queries", GEMMA, ["a", "b", "c"], { isQuery: true }, [3], 768, 768);
      const d = await shape("a gemma spec's documents", GEMMA, ["a", "b", "c"], { isQuery: false }, [3], 768, 768);
      ok(GEMMA.name === "embeddinggemma" && q[0] === "task: search result | query: a" && d[0] === "title: none | text: a", "gemma's query and document prompts are sent");
    }
    // A spec with no @width asks for none, and a bare spec with one asks for it.
    await shape("a spec with no width", parseSpec("qwen3-embedding:4b"), ["a", "b", "c"], { isQuery: false }, [3], undefined, 2560);
    await shape("a bare spec with a width", parseSpec("nomic-embed-text!bare@768"), ["a", "b", "c"], { isQuery: true }, [3], 768, 768);
    // expectDim is the harness's own width, not the spec's: eval-quant.ts's comes from its source table.
    await shape("a width expected that the spec does not name", parseSpec("qwen3-embedding:4b"), texts(40), { isQuery: true, expectDim: 2560 }, [32, 8], undefined, 2560);
    await shape("a width expected other than the spec's", QWEN, texts(3), { isQuery: true, expectDim: 2560 }, [3], 1024, 2560);

    // The width check (eval-longmemeval.ts, sweep-floor.ts, rerank-heldout.ts, eval-quant.ts): every vector, narrower or wider.
    {
      const one = await stubbed({ width: (p) => (p === 1 ? 512 : 1024) }, () => embedMany(QWEN, texts(3), { isQuery: true, expectDim: 1024 }));
      ok(one.result instanceof Error && one.result.message === "provider returned 512-wide vectors, 1024 expected", `one narrow vector in a batch is refused (${one.result instanceof Error ? one.result.message : "no error"})`);
      const wide = await stubbed({ width: (p) => (p === 2 ? 2048 : 1024) }, () => embedMany(QWEN, texts(3), { isQuery: true, expectDim: 1024 }));
      ok(wide.result instanceof Error && wide.result.message === "provider returned 2048-wide vectors, 1024 expected", `one wide vector in a batch is refused (${wide.result instanceof Error ? wide.result.message : "no error"})`);
      const later = await stubbed({ width: (p, call) => (call === 2 && p === 7 ? 512 : 1024) }, () => embedMany(QWEN, texts(70), { isQuery: true, expectDim: 1024 }));
      ok(later.sent.length === 2 && later.result instanceof Error && later.result.message === "provider returned 512-wide vectors, 1024 expected", `a narrow vector in the second of three batches is refused there, and no batch after it is sent (${later.sent.length} sent)`);
      const last = await stubbed({ width: (p, call) => (call === 3 && p === 0 ? 2048 : 1024) }, () => embedMany(QWEN, texts(70), { isQuery: true, expectDim: 1024 }));
      ok(last.sent.length === 3 && last.result instanceof Error && last.result.message === "provider returned 2048-wide vectors, 1024 expected", "a wide vector in the last batch is refused too");
      const noSpecWidth = await stubbed({ width: () => 1024 }, () => embedMany(parseSpec("qwen3-embedding:4b"), texts(3), { isQuery: true, expectDim: 2560 }));
      ok(noSpecWidth.result instanceof Error && noSpecWidth.result.message === "provider returned 1024-wide vectors, 2560 expected", "the width is checked when the spec names none: eval-quant.ts's comes from its table");
      const unchecked = await stubbed({ width: () => 512 }, () => embedMany(QWEN, texts(3), { isQuery: true }));
      ok(!(unchecked.result instanceof Error) && unchecked.result.every((v) => v.length === 512), "without expectDim any width is returned as it came");
    }
    // A provider's refusal, at the first batch or a later one: its status and the first 200 characters of what it said, and no batch after it.
    {
      const first = await stubbed({ refuse: { at: 1, status: 503, text: "z".repeat(300) } }, () => embedMany(QWEN, texts(70), { isQuery: true }));
      ok(first.sent.length === 1 && first.result instanceof Error && first.result.message === `503 ${"z".repeat(200)}`, "a refused first batch throws its status and 200 characters of its body, and sends no more");
      const later = await stubbed({ refuse: { at: 2, status: 429, text: "slow down" } }, () => embedMany(QWEN, texts(70), { isQuery: true }));
      ok(later.sent.length === 2 && later.result instanceof Error && later.result.message === "429 slow down", "a refused later batch throws too: no short result for the batches before it");
    }
    // Nothing to embed asks nothing.
    {
      const { sent, result } = await stubbed({}, () => embedMany(QWEN, [], { isQuery: true }));
      ok(sent.length === 0 && same(result, []), "an empty list sends no request and returns none");
    }
    ok(toVector([0.5, -1, 2e-7]) === "[0.5,-1,2e-7]", "toVector joins the numbers as JavaScript writes them");

    console.log(bad === 0 ? `eval-lib.ts self-check PASS (${n} checks)` : `eval-lib.ts self-check: ${bad} of ${n} FAILED`);
    process.exit(bad === 0 ? 0 : 1);
  })();
}

if (import.meta.main) {
  if (process.argv.includes("--self-check")) await selfCheck();
  else {
    console.error("usage: bun eval-lib.ts --self-check");
    process.exit(2);
  }
}

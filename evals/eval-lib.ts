#!/usr/bin/env bun
/**
 * eval-lib.ts — lib.ts's batched embedding call, held by its requests (SMD-4311).
 *
 * Seven harnesses carried their own `embedMany` loop and had drifted in the
 * batch, the width check and the cut. They now call lib.ts's one, each passing
 * its own options. This check holds that call keyless: `fetch` is stubbed, and
 * each harness's call shape is asked against it, so what reaches the provider
 * (the model, each batch's inputs after the cut and the prompt, `dimensions`)
 * and what comes back (in the order given, whatever order the provider
 * answers in) are pinned without a model or a credential.
 *
 *   bun eval-lib.ts --self-check     # CI
 */

import { applyPrompt, EVAL_BASE, embedMany, parseSpec, toVector, type Spec } from "./lib.ts";

type Sent = { url: string; method: string; body: { model: string; input: string[]; dimensions?: number } };
type Answer = { status: number; text?: string; width?: number };

/** A vector that names the text it embeds: its length, then a sum of its code units, then zeros to `width`. */
function vectorOf(input: string, width: number): number[] {
  let sum = 0;
  for (let i = 0; i < input.length; i++) sum = (sum * 31 + input.charCodeAt(i)) % 1_000_003;
  return [input.length, sum, ...Array.from({ length: Math.max(0, width - 2) }, () => 0)];
}

/**
 * Run `fn` with `fetch` answering as `answer` says, and return what was sent.
 * A good answer lists each input's vector in reverse order, each with its
 * index, so a caller that does not sort by index gets them backwards.
 */
async function stubbed<T>(answer: Answer, fn: () => Promise<T>): Promise<{ sent: Sent[]; result: T | Error }> {
  const real = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent["body"];
    sent.push({ url: String(url), method: String(init?.method), body });
    if (answer.status !== 200) return new Response(answer.text ?? "", { status: answer.status });
    const data = body.input.map((t, index) => ({ index, embedding: vectorOf(t, answer.width ?? 4) })).reverse();
    return Response.json({ data });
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
  const texts = (count: number, at = "t") => Array.from({ length: count }, (_, i) => `${at}${i} ${"word ".repeat(i % 3)}`.trim());
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  /** The inputs a call should send for `ts`: cut, then prompted. */
  const expected = (spec: Spec, ts: string[], isQuery: boolean, maxChars?: number) => ts.map((t) => applyPrompt(spec, maxChars === undefined ? t : t.slice(0, maxChars), isQuery));
  const QWEN = parseSpec("qwen3-embedding:4b@1024");
  const QWEN_NO_DIMS = parseSpec("qwen3-embedding:4b");
  const BARE: Spec = { name: "bge-m3:latest", mode: "bare" };

  return (async () => {
    // The prompt is the server's table's: a query is not sent as typed, a document is (both qwen3's).
    ok(applyPrompt(QWEN, "q", true) !== "q" && applyPrompt(QWEN, "d", false) === "d", "qwen3's query is prompted and its document is not, as the check's cases assume");

    // decompose-rerank.ts, query-decompose.ts: the spec's prompt, 32 to a request, no width check.
    {
      const ts = texts(70);
      const { sent, result } = await stubbed({ status: 200, width: 1024 }, () => embedMany(QWEN, ts, { isQuery: true }));
      ok(sent.length === 3 && same(sent.map((s) => s.body.input.length), [32, 32, 6]), `70 texts go in batches of 32, 32 and 6 (${sent.map((s) => s.body.input.length)})`);
      ok(sent.every((s) => s.url === `${EVAL_BASE}/embeddings` && s.method === "POST"), "each batch is a POST to the provider's /embeddings");
      ok(sent.every((s) => s.body.model === "qwen3-embedding:4b" && s.body.dimensions === 1024), "each batch names the model without its @width and asks for the spec's width");
      ok(same(sent.flatMap((s) => s.body.input), expected(QWEN, ts, true)), "each text is sent once, in order, under the query prompt");
      ok(!(result instanceof Error) && same(result, expected(QWEN, ts, true).map((t) => vectorOf(t, 1024))), "the vectors come back in the order given, though each batch is answered in reverse");
    }
    // eval-longmemeval.ts: its own batch (OB1_EVAL_BATCH) and the column's width, documents and queries.
    {
      const ts = texts(11, "s");
      const { sent, result } = await stubbed({ status: 200, width: 1024 }, () => embedMany(QWEN, ts, { isQuery: false, batch: 5, expectDim: 1024 }));
      ok(same(sent.map((s) => s.body.input.length), [5, 5, 1]), `a batch of 5 sends 5, 5 and 1 (${sent.map((s) => s.body.input.length)})`);
      ok(same(sent.flatMap((s) => s.body.input), expected(QWEN, ts, false)), "documents go under the document prompt");
      ok(!(result instanceof Error) && result.length === 11 && result.every((v) => v.length === 1024), "vectors of the expected width are returned");
    }
    // The width check: eval-longmemeval.ts, sweep-floor.ts, rerank-heldout.ts, eval-quant.ts.
    {
      const { result } = await stubbed({ status: 200, width: 512 }, () => embedMany(QWEN, texts(3), { isQuery: true, expectDim: 1024 }));
      ok(result instanceof Error && result.message === "provider returned 512-wide vectors, 1024 expected", `a vector of another width is refused (${result instanceof Error ? result.message : "no error"})`);
      const unchecked = await stubbed({ status: 200, width: 512 }, () => embedMany(QWEN, texts(3), { isQuery: true }));
      ok(!(unchecked.result instanceof Error) && unchecked.result.every((v) => v.length === 512), "without expectDim any width is returned as it came");
    }
    // sweep-floor.ts and eval-quant.ts: queries only, the result made literals (eval-quant).
    {
      const ts = texts(4, "q");
      const { sent, result } = await stubbed({ status: 200, width: 1024 }, () => embedMany(QWEN, ts, { isQuery: true, batch: 32, expectDim: 1024 }));
      ok(sent.length === 1 && same(sent[0].body.input, expected(QWEN, ts, true)), "a short list is one request under the query prompt");
      ok(!(result instanceof Error) && same(result.map(toVector), expected(QWEN, ts, true).map((t) => `[${vectorOf(t, 1024).join(",")}]`)), "toVector writes each vector as pgvector's literal");
    }
    // rerank-heldout.ts: each text cut to 8000 characters BEFORE its prompt.
    {
      const long = "x".repeat(9000), short = "short";
      const { sent } = await stubbed({ status: 200, width: 1024 }, () => embedMany(QWEN, [long, short], { isQuery: true, expectDim: 1024, maxChars: 8000 }));
      ok(same(sent[0].body.input, [applyPrompt(QWEN, "x".repeat(8000), true), applyPrompt(QWEN, short, true)]), "the cut is made before the prompt, so the prompt is whole and the text is 8000 characters");
    }
    // rerank-spike.ts: the spec's own call, then the bi-encoder bare, cut to 6000, asked for no width.
    {
      const ts = texts(3, "r");
      const own = await stubbed({ status: 200, width: 1024 }, () => embedMany(QWEN, ts, { isQuery: true }));
      ok(same(own.sent[0].body, { model: "qwen3-embedding:4b", input: expected(QWEN, ts, true), dimensions: 1024 }), "the spec's own call is the spec's body");
      const long = "y".repeat(7000);
      const bge = await stubbed({ status: 200, width: 1024 }, () => embedMany(BARE, [long, "plain"], { isQuery: true, maxChars: 6000 }));
      ok(same(bge.sent[0].body, { model: "bge-m3:latest", input: ["y".repeat(6000), "plain"] }), "a bare spec sends the text as typed, cut, with no prompt and no dimensions");
    }
    // A spec with no @width asks for none.
    {
      const { sent } = await stubbed({ status: 200, width: 2560 }, () => embedMany(QWEN_NO_DIMS, ["a"], { isQuery: false }));
      ok(!("dimensions" in sent[0].body), "a spec with no width sends no dimensions");
    }
    // A provider's refusal: its status and the first 200 characters of what it said.
    {
      const { sent, result } = await stubbed({ status: 503, text: "z".repeat(300) }, () => embedMany(QWEN, texts(40), { isQuery: true }));
      ok(sent.length === 1 && result instanceof Error && result.message === `503 ${"z".repeat(200)}`, "a refused batch throws its status and 200 characters of its body, and sends no more");
    }
    // Nothing to embed asks nothing.
    {
      const { sent, result } = await stubbed({ status: 200 }, () => embedMany(QWEN, [], { isQuery: true }));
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

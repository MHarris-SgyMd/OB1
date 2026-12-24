# 837. The harnesses' batched embedding call is one function — seven loops, drifted in their batch, width check and cut, now pass those to lib.ts's `embedMany`, and twelve vector-literal helpers are its `toVector` (SMD-4311)

**What changed.**
- **evals/lib.ts** gains `embedMany(spec, texts, { isQuery, batch = 32, expectDim, maxChars })`:
  - It sends `batch` texts to a request, each cut to `maxChars` first and then prompted as `applyPrompt` says.
  - It asks for `dimensions` when the spec names a width.
  - Each batch's vectors are put back in order by `index`.
  - With `expectDim` set, a vector of any other width is refused.
  - lib.ts also gains `toVector`, pgvector's text literal.
- **The seven loops call it:**
  - decompose-rerank.ts and query-decompose.ts: 32 to a request.
  - eval-longmemeval.ts: its `OB1_EVAL_BATCH` and the column's width.
  - sweep-floor.ts: queries only, with its batch and the width.
  - rerank-heldout.ts: the width and an 8000-character cut.
  - rerank-spike.ts: the spec's own call, and its bi-encoder arm as a bare spec (`BGE_SPEC`) cut to 6000.
  - eval-quant.ts: `embedQuestions` is gone; it calls `embedMany` and maps the vectors through `toVector`.
- **The twelve literal helpers become imports:** `toVector` in six files, `litOf` in store-composed.ts, and `lit` in decoy-admission.ts, eval-consolidate.ts, eval-filtered.ts, eval-graphrag.ts and eval-recency.ts. Every one of these files already loaded lib.ts, store-composed.ts through eval-corpus.ts, so no `.env` file loads at a new point. store-composed.ts imports lib.ts after eval-corpus.ts, which keeps that order.
- **evals/eval-lib.ts --self-check** (new) holds the call with `fetch` stubbed. CI runs it as "Eval embedding call", and so does db/ci-parity.sh.
- scripts/copied-code.json is rewritten: 1,753 code lines inside copies become 1,682.

**Why.** lib.ts exists because four harnesses had their own `embed` and sent three different prompts. Its batched form was then copied six times, with a seventh added since (eval-quant.ts). The copies had drifted:
- The batch was a literal in some and a constant in others.
- Four checked the width and three did not, with three wordings among the four.
- One cut before the prompt, and one cut only for a model other than the spec's.
- Two always embedded as a query: sweep-floor.ts and eval-quant.ts.
SMD-1900's planned harnesses would have made an eighth copy.

**Held.**
- **The check.** eval-lib.ts --self-check makes 91 checks. Before lib.ts loads, it sets its own provider at a port nothing answers, clears any proxy that could carry a request there, and sets a key no provider issued. It asks each harness's call shape, plus a gemma spec, a spec with no width, a bare spec with one, and a width expected other than the spec's. For every one it holds:
  - each request's URL, method and headers, the key's among them;
  - the model and `dimensions`, sent when the spec names a width and not otherwise;
  - the batches: 32, a harness's 5, and 100, over 32;
  - every input, cut and then prompted. The texts include an empty one, a duplicate, edge spaces, astral characters and texts past both cuts, documents and queries alike;
  - every vector back in the order given, when the stub answers each request rotated by its own count of places, so that most batches come back out of order, only a two-text one reversed, and in no one order that a caller could undo without sorting.

  It also holds the width refusal: a narrow or wide vector in one batch, in the second of three (where it stops, sending no more) or in the last, and with a spec that names no width. Without `expectDim` there is no refusal. And it holds a refused first or later batch, which throws its status and 200 characters of its body and sends no more; an empty list, which sends nothing; and `toVector`'s literal.
- **Mutants.** 40 of 40 mutants of `embedMany`, `toVector` and `parseSpec`'s gemma reading fail it. Among them: a reversed answer, a two-text batch unsorted, documents left uncut, the cut by code points, the headers dropped, a refused later batch skipped, empty texts dropped, texts trimmed or deduplicated, the width checked on the first vector only, by `<`, on the first or the last batch only, after every batch is sent, or from the spec's width, `dimensions` dropped for a bare spec, a fixed rotation undone instead of a sort, a batch over 32 cut short, and gemma read as auto.
- **Each harness's own call is held by review.** Which options a harness passes at its one-line call is not held by a check. A reviewer's 29 call-site mutants, such as a query flag flipped or a cut dropped, failed only the typecheck, and that once. The harnesses need a database and a model to run, and before this change their loops had no check at all.
- **Equivalence with main.** A kit run took main's seven loops verbatim and set them against `embedMany` on one stub. It covered 5 specs (prompted, bare, gemma, with and without a width), batches of 32 and 7, a good and a wrong width, a 200 and a 500 answer, and five lists. The lists included 9000- and 6001-character texts, an empty text and astral characters. In 1,700 of 1,700 cases the URL, the headers, every body and the answer were the same. The one allowed difference was the width refusal's words. Two controls each showed differences: a cut of 5000 for the bi-encoder, and rerank-heldout without its cut. A review pass built its own harness the same way and covered 43,680 cases: 12 specs; batches of 1, 7, 32 and 100; lone surrogates; and answers in shuffled order, short, without an index or not JSON. It found no difference but the two below.
- **Other checks.** The evals typecheck, check-consistency, check-unused and check-copies pass.
- **Not run.** The LongMemEval harnesses cannot run end to end until SMD-1899 rebuilds their corpora, so they were held by the equivalence run, not by a run.

**Measured after.** In scripts/copied-code.json, 1,753 → 1,682 code lines inside copies (127 copies, 93 files) on main d691a1770. With main b149f134e merged, 1,556 → 1,485 (119 copies, 93 files). eval-quant.ts and rerank-heldout.ts hold none.

**Two changes a run can see.**
- **The width refusal** reads `provider returned N-wide vectors, D expected` in all four harnesses that check. The three old wordings were "for a vector(D) column", "for vector(D)" and none. rerank-heldout.ts checked before putting the batch in order, so when a batch held vectors of more than one wrong width, its message could name a different one.
- **rerank-spike.ts's bi-encoder arm**, run with `OB1_RERANK_BGE` naming the same model as `OB1_EVAL_EMBED`, is now asked bare and cut. Before, that run happened to be prompted and not cut. Such a run compares a model with itself, and no other run changes.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The self-check passed 22 lib mutants that change a request or a result: a reversed answer, documents left uncut, the headers dropped, a refused later batch skipped, and others | mutant | Every case now holds the headers, the bodies and the results. The stub answers rotated. The cases add the shapes and the texts each mutant needed. |
| 2 | The check still passed 8 mutants: the width checked on the first or the last batch only, after every batch is sent, from the spec's width or only when the spec names one; `dimensions` sent as the expected width, or dropped for a bare spec with a width; a fixed rotation undone | mutant | Cases for each, and a rotation that varies by request. |
| 2 | Its "no request can leave" did not hold with a proxy set: Bun sent the dead-port request to the proxy, stub key included | run-it | The check clears the proxy variables before lib.ts loads. |
| tidy | The proxy variables the check deleted could be filled back in by lib.ts's loadEnv from a `.env` file, and a request then reached a proxy named there | cold-read, run-it | The check sets them empty: loadEnv leaves a set variable, and Bun reads an empty one as no proxy. |

**Tidied while the files were open.** Two of lib.ts's new lines wrapped. Four of eval-lib.ts's comments made true: a stub's rotation, a place's base, a text list's contents, which harnesses need a database. Its self-check written as an async function, as the other evals' are. rerank-spike.ts's `Spec` moved onto its type import. Five sentences of this record corrected or cleared.

**Not taken.**
- **Inline literals.** The literals written inline, not as a named helper, stay where they are: store-backends.ts, store-compare.ts, store-readmodel.ts, eval-replay.ts, eval-transitive-freshness.ts and priority.ts. So do the fixed fixture vectors in eval-projection-replay.ts and eval-graphrag.ts.
- **eval-supersession.ts**, which does not load lib.ts. Importing lib.ts there would load the `.env` files where it loads none.
- **lib.ts's one-text `embed`.** It keeps its own request, with a 100-character refusal body. It sends one text, not a list, and twelve evals modules call it.

# 811. The six store and filter harnesses build their corpora from two shared modules, evals/eval-corpus.ts and evals/synth-corpus.ts, and LanceDB's two stores share one base class, so jscpd finds 5 copies (40 lines) among them where it found 33 (495 lines) (SMD-5388)

**What changed.**
- **evals/eval-corpus.ts** (new) holds the real corpus.
  - The paths and model from `OB1_EVAL_CORPUS`, `OB1_EVAL_EMBED` and `OB1_EVAL_EMBED_CACHE`, refusing either file inside the repository. Then the read, refusing a missing file or one that does not parse. Then the SHA-keyed embedding cache, refusing to overwrite a broken one and written once at the end. Then the embed loop: each document whole, by window and its title as a query. Each harness calls `corpusPaths` for the first; `embedRealCorpus` does the other three.
  - It also holds the corpus's tiers and labels (`REAL_TIERS`, `REAL_LABELS`), its filters with their shares (`realFilters`) and `sample`.
  - It imports lib.ts for the embedding call, and lib.ts loads the `.env` files when it loads.
- **evals/synth-corpus.ts** (new) holds the synthetic corpus and the shapes both corpora share.
  - The synthetic corpus's points, queries and payload (`synthPoints`, `synthQueries`, `synthContent`).
  - Its tiers and arms (`SYNTH_TIERS`, `synthArms`).
  - Both corpora's `Tier`, `tiersAt`, `FilterShare` and `UNFILTERED`.
  - It is kept apart from eval-corpus.ts so a harness can import it without loading `.env`.
- **eval-filtered.ts, store-compare.ts, store-composed.ts and store-readmodel.ts** call `embedRealCorpus`. Each still draws its own tiers from its own seed: 968 with two tiers in eval-filtered, 1037 with three in the others, and store-composed's seeded recency in the same stream. The draws moved to a pass after the embedding. The embedding draws nothing from the stream, so each document gets the same tiers as before. eval-filtered's filters take their labels and tiers from the module too.
- **The `.env` files load at the same point as before.** store-backends.ts reads `OB1_STORE_PG_IMAGE` and `OB1_STORE_QDRANT_IMAGE` when it loads. So store-compare, store-composed and store-readmodel import eval-corpus.ts, and through it lib.ts, before store-backends.ts, as they imported lib.ts before it on main. eval-filtered, which does not import store-backends.ts, still imports lib.ts itself, after test-support.ts as before. store-scale.ts imports only synth-corpus.ts and still reads no `.env` file.
- **store-composed.ts, store-readmodel.ts and store-scale.ts** build the synthetic corpus from synth-corpus.ts.
- **store-backends.ts**: `LanceEngine` and `LanceReadModel` extend one `LanceTable` base. It holds the start, the batched load and timed index build, the prefiltered search with its effort levers, and the stop. A subclass names its payload columns and how a point becomes a row. `pct` and `mean` moved here from the four store harnesses, which each had a copy. The read model's row is named `ReadModelRow`.
- The three shapes SMD-5391 left for this ticket are named: the reader's refusal (`ReadRefusal`), an arm with its share (`FilterShare`) and the backend row (`ReadModelRow`).

**Why.** The six harnesses each carried their own copy of the corpus reader, the embedding cache, the tiers, the arms and the sampler, and store-backends.ts carried LanceDB's load, index build and search twice. A fix made in one copy reached only that harness, and the next comparison across them then measured different code without saying so. On 2026-12-15 jscpd found 32 copies (489 lines) among the six files; on main 0d2a4e89b it found 33 (495 lines).

**Held.** The corpus each harness builds is unchanged, byte for byte:
- A probe ran each harness on main and on this branch, cut where its corpus is built, with a 301-item fixture corpus and a deterministic stand-in for Ollama.
- It dumped the documents, points, filters, arms, queries, the synthetic corpus and the read model's content and refs.
- It ran each side with an empty cache (900 embeddings each, through the stand-in) and with the full one (no embeddings). It did both at the pushed commit and again after review pass 1.
- Every dump matched, and every cache file written matched.
- Standard output matched too, except one word: eval-filtered's progress line now says "(cached)", as the store harnesses' always did.

The refusals still refuse, with exit 2 on both sides, and a broken cache is left as it was. eval-filtered's wording is unchanged except for the article below. store-compare, store-composed and store-readmodel now give eval-filtered's fuller wording ("(output stays in /tmp)", "Rebuild it rather than trusting a partial file.", "Refusing to overwrite it."). In all four, "a embedding cache" now reads "an embedding cache".

A fake `docker` that logs its calls showed which images each harness asks for when a `.env` file names them. store-compare, store-composed and store-readmodel ask for the file's images and store-scale ignores the file, on main and on this branch alike.

A probe drove `LanceEngine` (both index kinds) and `LanceReadModel` (both kinds) through every method, twice on each side. Counts, appends and payload edits matched in all four runs. Search results matched main's within main's own run-to-run noise, since LanceDB's index build does not repeat exactly.

End to end on the fixture, eval-filtered printed the same report on both sides in two runs each, except its unfiltered control line. That line was 296 of 300 in both of main's runs and 298 and then 296 on this branch: it walks an HNSW index, whose build does not repeat exactly. Those runs came before review pass 1; after it, eval-filtered's corpus probe was run again and still matched.

store-compare, store-composed, store-readmodel (on the fixture) and store-scale (3,000 synthetic rows at 16 dimensions) each ran end to end on both sides, then on main a second time, and on this branch again after review pass 1.
- Every run exited 0, and every report had the same number of lines on both sides: 62, 77, 71 and 65.
- Every line that differed between main and this branch also differed between main's own two runs: latencies, and the recall of the approximate indexes, whose builds do not repeat exactly.
- Every line that matched between main's two runs matched on this branch: the arms' shares, the point and row counts, the exact rows, store-readmodel's zero-Postgres read and its re-read with Postgres stopped.

Also: the evals typecheck, check-unused and check-consistency pass. jscpd at the survey's settings (5.4.3, 70 tokens), over the six files and both new modules, finds 5 copies (40 lines), none of 15 lines or more.

**Tidied.** After the review passes, one reader read the lines this PR wrote for small tidy-ups. Its items and mine make 12 edits to comments in six code files and 12 to this record. Each code file transpiles to the same code as before. The record's numbers, code spans, ticket ids, dates, quoted text and table rows are unchanged, except where the row below corrects a claim. Among the comment edits: `pct`'s docblock said "by nearest rank", which its index rule is not when p/100 × n is whole, and the read model's `payloadFields` docblock named columns the method does not return.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | store-scale.ts took the synthetic corpus from eval-corpus.ts, which imports lib.ts, which loads the `.env` files: store-scale, which never read them, would take `OB1_STORE_EXTERNAL` or `OB1_STORE_SCALES` from a file | cold-read | evals/synth-corpus.ts, without lib.ts; store-scale.ts imports only it |
| 1 | store-compare, store-composed and store-readmodel now imported store-backends.ts before lib.ts, so the images it reads when it loads (`OB1_STORE_PG_IMAGE`, `OB1_STORE_QDRANT_IMAGE`) were read before the `.env` files loaded; a fake `docker` showed the pushed commit asking for the default images where main asked for the file's | cold-read | eval-corpus.ts imported before store-backends.ts, with a comment saying why |
| 1 | eval-filtered.ts still wrote out the four labels and the two tier keys that eval-corpus.ts holds, so a change there would not reach it | cold-read | its filters take `REAL_LABELS` and its tiers from `REAL_TIERS` |
| 1 | the record said eval-filtered's refusals kept their wording, but it printed "a embedding cache" too | cold-read | the record says the article changed in all four |
| 1 | the record's count after the change left out the new module: the jscpd script looked for a file name the module never had | run-it | counted again over all eight files: 5 copies, 40 lines |
| 2 | the record said all four real-corpus harnesses import eval-corpus.ts before store-backends.ts, but eval-filtered does not import store-backends.ts at all | cold-read | the record names the three that do, and says where eval-filtered loads lib.ts |
| 2 | the record said two of SMD-5391's three shapes were named, then named the third | cold-read | the record says all three are named |
| 3 | two comments in store-composed.ts cited store-compare.ts by line (`:288`, `:326-348`), and this change moved that code about 80 lines up | cold-read | each cites the code by name: the hybrid arm, `pgHybridOneStatement` |
| 3 | store-compare.ts's header said it cached "exactly as eval-filtered.ts caches" and its data handling "mirrors" eval-filtered's, where both now share eval-corpus.ts | cold-read | the header names the shared module |
| 3 | the PR's description still named one module and the first count (6 copies, 52 lines) | cold-read | rewritten to the branch as it stands |
| tidy | the record said `embedRealCorpus` does all four steps of the real corpus's build, but each harness calls `corpusPaths` for the first | cold-read | the record says which call does which |

**Not taken.**
- The five copies jscpd still finds, 6 to 10 lines each, all between store-composed.ts and store-readmodel.ts: the opening of the real corpus's build (the call and its seed), the exact-oracle loop, the measure loop's opening and the `OB1_STORE_SCALES` parse. Each is a few lines of its own harness's run. Folding them would hide part of either harness's measurement behind a shared function, and lines this short can be checked side by side.
- No `--self-check` for the harnesses: none had one. The ticket asked to compare output on a fixture corpus instead, and there was none, so the probes built one. The probes and the fixture stay on the maintainer's Mac, in `~/.cache/smd5388/probe/`.

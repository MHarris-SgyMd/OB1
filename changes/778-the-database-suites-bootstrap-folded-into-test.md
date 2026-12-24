# 778. The database suites' bootstrap folded into test-support.ts — one stub provider, one environment, one start of the server; twelve suites moved (SMD-4327)

**What changed.** Each database suite opened with the same scaffold, typed again: a stub provider on a port (or on the fetch path), the environment the server reads at its first request, the schema reset, then the MCP server loaded, held to be the MCP server and served.
- **`DATABASE_URL`.** Eight suites checked it by hand (`test-e2e-sql`, `test-egress`, `test-embedding-dimensions`, `test-local-provider`, `test-plugin-ports`, `test-plugins-sql`, `test-rest-sql`, `test-store-sql`); they call `db/test-support.ts`'s `requireDatabaseUrl`, as the other five did.
- **The shared pieces**, in `server-portable/test-support.ts`:
  - `stubAnswer(opts)` is a stub provider's answer. The suite's own `answer` is asked first, with the request's path, its body parsed and its text; a Response it returns ends the request. Then a GET (a server's re-probe of `/models`) is answered with an empty list, `/embeddings` with `oneHot(dim, axis)` at the text's axis, its length by default, and anything else as a chat call answering with the suite's `metadata`. The body is parsed before the suite's answer is asked, so one that is not JSON throws as the answer does; every provider call the server makes sends JSON.
  - `axisFor(sentinels)` is the sentinel family's axis: the first sentinel a text holds, or one past the last.
  - `stubProvider(opts)` serves the answer on a port of its own and gives its base; `stubFetch(base, opts)` answers a host the suite names on the fetch path (the base itself or a path under it, so a loopback base leaves the suite's own requests to the server alone) and returns the fetch it replaced; a throw from the suite's answer is thrown from fetch, as a refused connection's is.
  - `serveMcp(assert)` loads the MCP server, holds it to be the MCP server (the suite's row as before) and serves its export's every field on 127.0.0.1, as `test-server` served it; the other suites served its `fetch` alone, and the stack exports nothing else `Bun.serve` reads, so they serve the same.
  - `bootBrain(assert, opts)` resets the schema, sets the common environment (the SQL store at the URL, the stub as the provider, declared local to the egress gate, the two models and the width, no OpenRouter credential), then the suite's own variables over it (`undefined` deletes one), and serves; it returns the server, its base and a client for each key. It runs once a process: a second call throws, since it would reset the schema under the server already running. Its doc says where keys go, that the rest of the process's environment reaches the server, and that most variables changed after the first request are ignored.
- **The suites moved**, one commit each. Each keeps its keys, its own knobs with their reasons beside them, and its stub's special cases as its own answer.
  - `test-audit`, `test-agents`, `test-update-delete`: the stub whole, but for `test-update-delete`'s record of each text it embeds.
  - `test-embedding-dimensions`: its embeddings at the width asked for, unless told to ignore it, stay its own.
  - `test-local-provider`: its record of every request, the decide tier's `/info` and its width and type set mid-run stay its own; the case-specific providers later in the suite are untouched.
  - `test-chunking`, `test-chunk-context`: their sentinels on `axisFor`; tarpits, slow bodies, refused batches and blurb modes stay their own.
  - `test-egress`: its stub's handler is `stubAnswer`'s, kept named, since [9] serves it again on the stub's own port and [10] and [11] on ports of their own. Its environment deletes, over `bootBrain`'s block, `OB1_LLM_LOCAL` and every other knob that would let a call leave: it is the one suite that boots with the stub not declared local.
  - `test-e2e-sql`, `test-rest-sql`: their stub on `stubFetch` at `https://stub.invalid/v1`; e2e's down modes, recorded bodies and hang until stopped, and rest-sql's inference and action items, stay their own. Over the block, `OB1_STORE` stays unset, `OB1_METADATA_MODEL` is deleted (below), and `OPENROUTER_API_KEY` is `stub`. rest-sql still serves the REST core itself, beside the MCP server.
  - `test-server` and `test-auth` boot no database: their environment stays their own, and they come up through `serveMcp`; `test-server`'s stub is `stubProvider`, its hold and delay its own answer.
- **Tidied with the move.** `test-update-delete`'s note on the `OB1_LLM_LOCAL` it once missed is told in the comment over the new helpers now, and the suite and its cause in this record (below). The deletes of `SUPABASE_SERVICE_ROLE_KEY` go from the five moved suites that made one (`test-local-provider`, `test-egress`, `test-e2e-sql`, `test-rest-sql`, `test-auth`): the server has read it nowhere since SMD-3152 retired the PostgREST store, and only preflight reads it, to warn that it is unused.

**Why.** A knob every suite needs was set suite by suite. When the egress gate landed (SMD-1903), `OB1_LLM_LOCAL` was added to each, and CI caught the one that was missed (`test-update-delete`, which BSD grep reads as binary). The ten database suites now take it from one place, and a suite that must not have it says so in its own environment.

**Held.** No assertion changes. Each suite was run on main at the branch point and on the branch's code at review pass 1, and the twelve moved suites again at pass 2, each database suite on a Postgres of its own (`db/with-postgres.sh`, not ci-parity's one shared Postgres):

| Suite | Assertions, before and after |
|---|---|
| test-server | 2,194 |
| test-auth | 247 |
| test-audit | 66 |
| test-agents | 117 |
| test-update-delete | 98 |
| test-embedding-dimensions | 11 |
| test-local-provider | 322 |
| test-chunking | 43 |
| test-chunk-context | 21 |
| test-egress | 167 |
| test-e2e-sql | 797 |
| test-rest-sql | 758 |
| test-store-sql, test-plugins-sql, test-plugin-ports (`requireDatabaseUrl` alone) | 393, 146, 1,424 |

Every run passed every row. The rows were compared whole, their details in parentheses included, with only ids, ISO times and ports masked (millisecond values were left in, and read as timings). Where the branch's rows differ from main's, each difference is a value the run measures or draws (an id, a trace, a timing, a count within a time window), or an order the suite does not fix: results of one score listed by their random ids (four of `test-e2e-sql`'s rows: two of them seen to vary between two runs of main, and one, the plan_context row, listing the tickets its top five hits name, which its ties changed), entries a suite sorts before comparing them (`test-audit`'s two events of one transaction, `test-rest-sql`'s two action items), and `test-egress`'s outage row, which quotes the child servers' log lines in the order they came (seen to vary between two runs of the branch). For the six suites run twice on main, every row that differed from the branch's but not between the two main runs was read, and each was one of these.

At review pass 2 the environment each of the twelve suites hands its server was captured as the server loads, on main and on the branch, in a plain shell and in one carrying `OB1_METADATA_MODEL`, `OB1_LLM_LOCAL`, `OPENROUTER_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `OB1_STORE` of its own: the plain runs are the same, and the other differs only by the two changes this record lists (the key the five suites no longer delete, under "Tidied with the move", and `OB1_METADATA_MODEL` in two). The snapshot held the variables named `OB1_*`, `MCP_*`, `DATABASE_*`, `OPENROUTER*`, `SUPABASE*`, `OTEL_*`, `COMPOSE_*` and `PORT*`. All 48 runs passed every row.

At review pass 3, 32 mechanisms the move carried (each suite's special answers, its own variables, its stub's records) were mutated the same way on main and on the branch, CI's `OB1_BACKGROUND_SLOTS=off` set: every one gives the same tally on both, and 31 the same failing rows (the 32nd, e2e's "refused" mode, fails the same 59 rows, their search details differing). Two pass on both, gaps the suites had before this change: no row reads a GET out of `test-local-provider`'s record of every request, and none reads how `test-server`'s stub answers GET `/models`, so this record's "answered as before" for `test-server`'s six GETs (below) is held by the stub's code, not by a row (SMD-5362). Main's own `test-e2e-sql` failed one row once in those runs ("a brain without 095: the same hits in the same order"), a row an order of tied scores may decide (SMD-5363).

Mutants of the shared code, each run against the suites it reaches, the file restored after each:
- `bootBrain` without `OB1_LLM_LOCAL`, the ticket's: the egress gate refuses the stub's calls, and seven of the ten `bootBrain` suites stop before their tally; `test-agents` fails a row. Two pass: `test-egress`, which deletes the flag itself, and `test-audit`, whose rows read the audit trail, which a capture the gate refused still writes.
- `bootBrain` ignoring the suite's own variables: stops `test-audit` and `test-egress`, the two it was run on.
- The suite's own answer never asked: fails rows in `test-chunk-context` (10), `test-chunking` (19), `test-embedding-dimensions` (7), `test-update-delete` (1), `test-egress` (11), `test-e2e-sql` (98) and `test-server` (12), and stops `test-local-provider`.
- `stubFetch` letting its host through to the network: stops `test-e2e-sql` and fails 30 of `test-rest-sql`'s rows.
- The default vector moved one axis on passes all seven suites it was run on: a shift of every vector keeps every ranking. Every text on one axis instead fails rows in `test-update-delete` (1), `test-chunking` (2), `test-rest-sql` (1) and `test-e2e-sql` (3); `test-agents` reads no vector, and `test-chunk-context`'s rows ask whether a thought is found, not where it ranks.

The server-portable, mcp-server and evals typechecks pass, `dashboard/test-parts-page.ts` (which imports `test-support.ts`) passes, and so does `scripts/check-consistency.ts`.

What a run can tell apart from before:
- A `DATABASE_URL` of white space alone stops the eight suites with the hint, where it failed later at the connection.
- The shared stub's embedding answer carries the request's `model`, where `test-e2e-sql`'s, `test-rest-sql`'s and `test-server`'s carried none; the server does not read it.
- A GET to a stub answers with the empty list. The stubs of six suites (`test-audit`, `test-agents`, `test-update-delete`, `test-embedding-dimensions`, `test-chunking`, `test-chunk-context`) failed to parse one and answered 500, a provider down to the server's re-probe; those of `test-e2e-sql`, `test-rest-sql` and `test-local-provider` answered it as a chat call, and the re-probe reads only the status. A temporary line counting the GETs each moved suite's stub received read none in those six, nor in `test-e2e-sql`, `test-rest-sql` or `test-egress`; `test-local-provider`'s seven were all its own `/info`, and `test-server`'s six (GET `/models`) were answered as before.
- `test-e2e-sql` and `test-rest-sql` delete `OB1_METADATA_MODEL`, where they inherited the shell's; CI sets none.
- `test-e2e-sql`'s and `test-rest-sql`'s stub answers carry `application/json;charset=utf-8`, where they said `application/json`; the server reads no provider answer's content type.
- The schema is reset after the stub starts, where nine suites reset it first: nothing reads the order.
- `test-e2e-sql`'s hang listens on the request's signal, which carries the caller's reason, where it read the caller's own (measured on this Bun: the same object).

**Tidied while the files were open.** A tidy read after the three review passes reworded the helpers' docs and this record, mended four suite comments the move had left stale, and dropped `test-rest-sql`'s unused `MCP` binding. No other code changed.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `bootBrain` reached the schema reset by a path read at run time, for a reason that was false: `mcp-server`'s suite and the server suites already import `db/test-support.ts`, so no typecheck was kept off it | cold-read | a plain import; the reason gone from the doc and this record |
| 1 | The counts came from runs with a temporary counter in `test-support.ts`, three suites' "after" was main with the first commit, and the row comparison had dropped every detail in parentheses | cold-read | every suite run again on this pass's code, its rows compared whole |
| 1 | This record named the wrong ticket for the server's last read of `SUPABASE_SERVICE_ROLE_KEY` (SMD-4739 for SMD-3152), said the suites ran as ci-parity runs them, called `OB1_METADATA_MODEL` unset where it is now deleted, miscounted the stubs that read no GET, put two row orders down as seen on main that were seen on the branch, gave [9] a port of its own, and left out the stubs' new content type and that the body is parsed before the suite's answer | cold-read | each corrected |
| 2 | `bootBrain`'s doc said a knob turned after it returned is dead: one turned before the first request is live, and a `MCP_ACCESS_KEYS` replaced then loses the stack's key and fails the suite in a JSON parse. Nor did it say where keys go, or that the rest of the process's environment reaches the server | walkthrough | the doc says each |
| 2 | A second `bootBrain` in one process reset the schema under the running server, and in the walkthrough, whose second call set `MCP_ACCESS_KEYS` again, failed under the label "the server under test is the MCP server" | walkthrough | it throws, saying why; a probe run once (not a suite) shows the first call boots and the second throws, and fails with the guard taken out |
| 2 | `stubFetch` took any URL that began with its base, so a base of `http://127.0.0.1` answered the suite's own MCP requests as the stub, the rows reading empty replies | walkthrough | the base itself or a path under it; the same probe shows `/v1x` and `/v10` going out, and fails with the old match |
| 2 | `axisFor`'s doc left out that a search whose embedding got no answer still finds a sentinel by its words, and `provider`'s which paths the server adds | walkthrough | said |
| 3 | Pass 2's new sentences said more than the code does: every failed embedding falling back to words (a refused one refuses the search), every variable read once (root.ts names a few read where they are used); and this record said all fifteen suites ran at pass 2 (twelve did), that millisecond values were masked (macOS sed has no `\b`), and miscounted the rows whose order ties decide | cold-read | each narrowed to what the code and the runs show |
| 3 | No check lost in the move: the same 32 mutations of moved mechanisms caught alike on main and on the branch (confirmation) | mutant | none needed |

**Not taken.**
- The plugin suites' stub and start (`test-plugins`, `test-plugins-sql`, `test-plugin-ports`), which the ticket put last: SMD-3477 may rewrite them, as SMD-4323 left their client for the same reason. Two of them call `requireDatabaseUrl` now, the ticket's first step naming them.
- `test-store-sql` boots no server: `requireDatabaseUrl` is its whole change.
- The evals that boot the server the same way (`evals/_write-path-arm.ts`, `evals/eval-priority.ts`, `evals/_chunk-e2e-child.ts`): SMD-3890 gives the evals adapters of their own.
- A run of `./db/ci-parity.sh` before the push: this pull request's CI runs every suite.
- Three things pass 2's author found outside this change: `mcpClient` (SMD-4323's) gives an answer holding no MCP message a bare JSON parse error, and reads an answer with neither a result nor an error as an empty reply where a guard could say so, which would change a reading that change's record documents (SMD-5361); and `db/test-support.ts`'s `createAssert` does not say that a suite which never calls `report()` exits 0 with a failed row, and hangs while a server listens (a comment on SMD-4688).

# 864. preflight's direct-connection block moves to preflight/schema/, ten areas run in order over one connection; the report is unchanged (SMD-4720)

PR 2 of SMD-4720.

**What changed.**

- **Ten areas** under `server-portable/preflight/schema/`. Each exports `check(ctx, s)` and `CHECKS`: the names of the checks it adds, in the order it first adds each.

  | Area | Its checks | Lines |
  | --- | --- | --- |
  | `capture.ts` | vector extension, atomic capture, write privileges, fingerprint backfill | 875 |
  | `audit.ts` | audit trail, audit events, lineage, agent identity | 839 |
  | `search.ts` | keyword search, hybrid search, stats summary, provenance | 131 |
  | `claims.ts` | worker claims through thought mentions (13) | 846 |
  | `forget.ts` | forget definer, forgotten | 82 |
  | `plan.ts` | the signatures, transaction isolation, the filtered search, the planner's memory, the walk, the chunk context column and the indexes (12) | 1,195 |
  | `embedding.ts` | embedding contract, vector models, updated_at trigger | 215 |
  | `passes.ts` | the re-embed, consolidate and retag passes, proposals, settled parts, priority findings, threads | 967 |
  | `ledger.ts` | migration ledger, plugin tables, schema version, query log, tier | 338 |
  | `workers.ts` | workers, sleep, tasks, slot relay | 663 |

  Each area holds main's lines, moved as they were. A line is dedented from the block's eight spaces to the function's two. The exception is a line that starts inside a multi-line template literal: it keeps its bytes, so every SQL text and message stays as it was.
- **What the areas share.**
  - `index.ts` holds three things: `AREAS`, the areas in their order; `run(ctx, s0)`, which calls them in that order; and `DIRECT_CHECKS`, the areas' `CHECKS` joined in that order. `run` hands each area what the areas before it found. Only two areas hand anything on. The capture area hands on its reads of the ledger and the facts, what it read of the capture functions (035's sentinel, the signature SQL), the role's quoted name, and the remedies built from them. The embedding area hands on the recorded contract, the column's width, and whether the model-label column stands.
  - `state.ts` types the base that preflight.ts hands `run`: the connection, the report's rows, the access keys' records, the flags the `catch` reads, and the settings preflight.ts derives (the re-embed key's fit, the re-tag settings). The `SQL` class is not passed: no area reads it.
  - `shared.ts` holds the 10 constants and helpers that more than one area reads. One of them, `providerWaitWords`, reaches its second area only through `allWaitWords`. A constant that only one area reads moved into that area.
- **Adding a check.** Its `add()` calls go in the area whose checks it sits among; each area's header names them. Its name goes in that area's `CHECKS`, at the place of its first `add()`. If it needs a value an earlier area found, its area reads that value through its `Pick<…Out, …>`, and the earlier area returns it; `run` spreads only capture's and embedding's returns, so a value from another area needs `run` to spread that one too, or the typecheck fails. A check that can run and add no row needs a flag in `Quiet` for the `catch`, as the review list's has. A new area is a file under `schema/`: named in `AREAS`, called in `run` in that order, and spread into `DIRECT_CHECKS`. index.ts's header says all this, and test-preflight [4] fails until these agree.
- **preflight.ts** keeps the data layer, the schema row, the `--deep` probes, the typed-decision tier and the report. It goes from 6,671 lines to 730. Its two `let` flags, for checks that ran and had nothing to say, are now one `quiet` object, so a flag that an area sets before a throw still holds when the `catch` reads it.
- **What else changed in the moved text.**
  - The `export` on the 10 shared names.
  - The dynamic imports' paths, since the areas sit two folders deeper.
  - The two flags' assignments, now on the one object.
  - Imports made static. preflight.ts's two top-level dynamic imports, of db/config.mjs (`PUBLIC_THOUGHTS_EXISTS`) and db/plan-config.mjs (`REAPPLY_COMMAND`, `plan039`, `walkRemedy`), are now static imports in the areas that read them. So are two plan-config.mjs constants that the capture area imported but did not use itself: `RELEASE_SHIPPED_RE` (in claims) and `THOUGHT_STATS_SHIPPED_RE` (in search). Nothing loads at a different time: config.mjs was a static import already, and plan-config.mjs was in the static graph through search-path.ts.
  - Comments that pointed at text now in another file. Each now says where that text is.
  - One path. `pluginMigrationsDir` builds the plugins' folder from its own file's place. That file is now two folders deeper, so the path climbs two more.
- **test-preflight [4]** used to read the block's `add()` calls between two anchors in preflight.ts. It now checks that:
  - `run` calls every area once, in `AREAS`' order;
  - each area's `CHECKS` names exactly the checks it adds, in order;
  - `DIRECT_CHECKS` is the areas' lists joined in that order, with no name twice;
  - no `add()` sits elsewhere in the `try`: not in preflight.ts around `run`, and not in a file under `schema/` that `AREAS` does not name.
- **test-schema** read preflight.ts's source in two places:
  - the remedies' migration file names (part 1), now read from preflight.ts and every module under `preflight/`;
  - 066's predicate in the lineage census (part 3), now counted once over preflight.ts and every module under `preflight/`. It is in `audit.ts`.
- **Check 47's `NAMED_NOT_READ`** lists the seven areas whose messages name db/README.md.
- **`scripts/copied-code.json`**: preflight.ts's one copy (two 8-line ends in the pass checks, 16 lines) moved with its code to `passes.ts`. The total is main's: 1,485 on the branch's base, 1,453 with main merged in.

**Why.** The direct-connection block was 5,200 lines in one `try`. Every check was a statement over the block's local variables, and nearly every migration PR edits the block. This PR cuts it into areas that a migration PR can edit one at a time, and names the state they share.

**Held.**

- **The report.** main's preflight.ts and this branch's ran one after the other on the same environment, every configuration but one (`base-text`, the text report) with `--json`. Probe times and clock ages were masked on both sides. The two outputs were equal for every configuration: 85 with the database refused, then 19 each on an empty, a migrated and a seeded database. The compare caught the plugins' folder path above: before the fix, a plugin's tables passed on the branch where they fail on main, as the wrong folder held no migrations and the plugin so had none to lack.
- **The move.** Compared with main, indentation ignored, 89 of the removed lines do not reappear unchanged. They are:
  - 12 imports preflight.ts no longer needs;
  - 4 lines of its two top-level dynamic imports and their comment;
  - 7 lines of the old `DIRECT_CHECKS`;
  - 7 lines of the flags (the two `let`s and their comment, the two assignments, the `catch`'s line);
  - the 10 `export`s;
  - 17 dynamic import paths (capture's import of plan-config.mjs also drops the two constants above);
  - the plugins' folder path;
  - 31 lines of comments: 29 that pointed at text now in another file, and 2 rewrapped to the file's width.
- **[4] has teeth.** Its source checks, lifted out and run alone, fail under each of ten mutants. Six concern the lists: a check left out of its area's `CHECKS`, a new `add()` that no list names, two names swapped in a list, two areas run out of order, an area left out of `DIRECT_CHECKS`, and a name two areas add. Four put an `add()` outside the areas: in preflight.ts beside `run`, in preflight.ts above an inner `try`, in shared.ts, and in a file under a subfolder of `schema/`. The checks still pass, as they should, when preflight.ts's `quiet` is moved among its other top-level state.
- **The image.** With the files laid out as server-portable/Dockerfile copies them, preflight.ts bundles. The folder's COPY, which PR 1 added, takes `schema/` with it. With the folder left out, the bundle fails on each of preflight.ts's twelve imports from it, `./preflight/schema/index.ts` among them.
- **Checks.** server-portable's and db's typechecks, `bun scripts/check-consistency.ts`, check-unused and check-copies pass.
- **Suites**, with these assertion counts: test-preflight 1,259 and test-schema 4,340 on the branch's last code, with main merged in; on the build before the review passes' fixes, test-server 2,400, test-plugins 308, test-plugins-sql 146 (the plugin tables row), test-local-provider 322, test-search-path 35, and test-live's long shard ([9] and [29] run preflight) 396.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | test-preflight [4] read only the ten areas, so an `add()` in preflight.ts beside `run`, in shared.ts or in a file `AREAS` does not name would be in no list and silent after a throw | mutant | [4] holds that no `add()` sits anywhere else in the `try` |
| 1 | part 3's predicate count read `audit.ts` alone, where it had read the whole block | cold-read | it counts over preflight.ts and every module under `preflight/` |
| 1 | comments that pointed at text now in another file ("the catch below", rows "above" or "below", "this block", "this file", two docblocks split from the constants they explain, the Dockerfile's "imported by preflight.ts"), and one that a static value import of a `.mjs` fails the typecheck, which this PR's areas disprove | cold-read | each says where the text is, or what holds |
| 1 | the base passed the `SQL` class, which no area reads | cold-read | it is not passed |
| 1 | the record's move tally gave 18 import paths for 17 and called two dynamic imports settings destructures, left the static imports out of what changed, said `forms` is handed on, and credited the image's COPY to this PR | run-it | it gives the counts and names each |
| 2 | [4] read each area's names as a set of its own, so a name two areas add, listed twice in `DIRECT_CHECKS`, passed, and the catch would write two rows for it | mutant | [4] holds that no name is listed twice |
| 2 | [4]'s search for an `add()` elsewhere read `schema/`'s top level alone, and found preflight.ts's `try` from `const quiet`, so moving that line would have failed it falsely | mutant | it reads `schema/` recursively and finds the `try` around `run`, with an assertion of its own that it does |
| 2 | two plan-config.mjs constants reached claims and search through the capture area's state, as if capture had found them | cold-read | the two areas import them |
| 2 | three comments still pointed at a row in another file, one of pass 1's said it explained 173's sentences, the dynamic import's comment gave no reason, state.ts's header left out what `Base` holds, and the area table's counts were from before pass 1 | cold-read | each says what holds |
| 3 | [4] found the `try` around `run` as the nearest `try {` before it, so an inner `try` added between would hide the lines above it | mutant | it takes the `try` the `if (conn)` before `run` opens |
| 3 | three comments in passes.ts and one in plan.ts still pointed "above" at rows now in embedding.ts and search.ts, and comments in db/version.mjs and root.ts named preflight.ts for what its modules now import | cold-read | each names the file |
| 3 | nothing said how a later PR adds a check; the record gave plan.ts two line counts, said each area's type names exactly what it reads (the base is whole), left the embedding area's two other values out, and called the lineage census the proposals census | cold-read | index.ts's header and the record say how a check is added, and the record says what holds |

## Not taken

- **One context for the areas.** The ticket names `{env, add, sql, conn, resolvedEmbed, deep}`. The areas get two objects instead: the configuration's context, and the state. What earlier areas found is not configuration. Each area gets the base whole, and its type picks exactly what it reads of what earlier areas found.
- **Smaller areas.** `plan.ts` is 1,195 lines. Its signature checks and planner checks share one catalog read (`catalog`), so they stay together.

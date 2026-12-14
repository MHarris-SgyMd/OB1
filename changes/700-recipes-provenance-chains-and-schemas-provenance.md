# 700. `recipes/provenance-chains` and `schemas/provenance-chains` retire: migration 025 owns derivation (SMD-2142)

**What changed.**
- **Deleted:** `recipes/provenance-chains/` (its README, `backfill.mjs`, `eval.mjs`, `mcp-tools.ts` and metadata) and `schemas/provenance-chains/` (its README, `schema.sql` and metadata).
- **Grants:** the `community` group loses its two function rows, `merge_thought_provenance_metadata(uuid, jsonb)` and `merge_thought_eval_metadata(uuid, jsonb)` (`db/config.mjs`, and the `db/README.md` table).
- **Suites:**
  - `integrations/test-writes.ts` loses its three guards on `mcp-tools.ts`, and `TEXT_ONLY` is empty.
  - `db/test-schema.ts` [40] and `db/test-live.ts` [18] expect ten SQL files under `schemas/`, where they expected eleven. Their other counts read the grant group, so they follow it.
  - Comments in `db/test-live.ts` [18] and `server-portable/test-preflight.ts` no longer describe the schema as present.
- **The checker:** check 24's two `POSTGREST_EXCEPTIONS` rows go, so the class is sixteen files with a call site, plus two reached through a lib. The four rows that recorded upstream text in the deleted files go too.
- **Records:** `docs/vendored-disposition.md` shows the retirement in the rollup (keep 62, remove 25, the PostgREST class 18 in 12), the script table, the schemas and recipes tables, and the paragraph on retirements. The root README's two rows for the recipe now point there.
- **Pointers to it:**
  - typed-edge-classifier's `--mirror-supersedes` writes `thoughts.supersedes`. That column is migration 025's, and its contract is the same: the newer thought points at the one it replaces. The flag's help, the code comments and the README now name 025. So does `schemas/typed-reasoning-edges/README.md`. Both READMEs also say the core sets that column itself, through `update_thought` and an accepted proposal, so the mirror's raw write is SMD-2141's to keep or drop; the classifier's reason for mirroring is now that search labels a superseded hit from the column, `trace_provenance` walking `derived_from` alone.
  - `skills/deleting-thoughts` had told the agent to run `find_derivatives` "where the provenance-chains recipe's tools are connected". It now asks whoever runs the brain to run 025's function, since no tool exposes it yet (SMD-3260).
  - editorial-policy's README and auditor no longer name provenance-chains or lint-sweep as senders of a fixed OpenRouter Referer; the atomizer is the one left.

**The version contract.** `db/config.mjs` ships in the `ob1-migrate` image, so the grant change is inside the contract. No MAJOR bullet in MAINTAINING.md covers it: `--grant`, `--exact` and the `community` group name keep their meaning, and no shipped table, column or function is dropped (the schema was applied by hand, not by a migration). A role re-granted with `--exact` loses `EXECUTE` on the schema's two functions, as `--exact` drops anything the groups do not list; no client in the tree calls them. The recipe and the schema are outside the contract. So this is a minor with an upgrade line.

**Why** (decided 2026-10-25). 025 took the schema's shape, not its files: `derived_from` and `supersedes` are core columns, `derivation_method` lives in metadata, and there is no layer. A port would have kept a second derivation mechanism alive.

**Not here.**
- Whether 025's two reads become core operations is SMD-3260's question.
- History stays as written: `changes/`, `CHANGELOG.md`, migration 025's header, the checker's notes on what it once found in the schema, and preflight's warning about upstream's `trace_provenance` body.
- The disposition doc's paragraph on the SQL-shim rule names the recipe among the scripts it governed. That paragraph is the record of the rule.
- typed-edge-classifier still speaks PostgREST. Its port, and its mirror's fate, are SMD-2141's.

**Checks run.** The consistency checker on 79fbff93 and every review commit; test-writes (18/18) on 79fbff93 and c054c9b1; test-schema (3972/3972) and tsc in db, server-portable and scripts on 79fbff93; Brain Checks green on every head from f8908078 (its run on 79fbff93 failed test-live [18]'s count, which that commit had missed); pass 3's scratch-brain run of the Upgrading line on f18fcc4e. `git grep -n provenance-chains` outside `changes/` and `CHANGELOG.md` finds only the history named above, the retirement records and this ticket's notes.

**Tidied while the files were open.** After the three passes, a tidy read: the record's pointer bullet now says what passes 1 and 2 added to the two READMEs, and its checks line names each run and the commit it ran on; the classifier's comment sentence re-wrapped (its words and code unchanged); the root README's row and the disposition doc's schema bullet reworded where they read awkwardly.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | A cold read of the diff; a search for indirect references (metadata, the store's provenance methods, `derivation_*` names); and two mutants, each caught: check 24's row put back (the checker refuses a row for a file that is gone) and the two grant rows put back (test-schema [40] fails twice, naming both functions absent). Findings: the two READMEs that now name `thoughts.supersedes` as 025's column read as endorsing the mirror's raw write of it, where the core sets it through `update_thought` and an accepted proposal; the Upgrading line left out the schema's two CHECK constraints and its index; the Suites bullet missed test-live [18]'s count, which CI caught | cold-read, mutant, automated | d8da9518 |
| 2 | A second cold read by a reader not shown pass 1's conclusions, with the counts recomputed (check 24's sixteen in twelve recipes plus two through a lib, the remove list's 25, ten schema files) and pass 1's claim about `update_thought` checked against `WOULD_CYCLE`: the fragment said a role granted `EXECUTE` on the two merge functions keeps it and that no grant is revoked, where `--grant --exact` revokes what the groups no longer list; the Upgrading line gave no way to remove what a brain keeps, the only rollback having gone with the file; typed-edge-classifier's mirror recommendation, now resting on 025, gave as its first reason a `trace_provenance` that reads `supersedes`, where 025's walks `derived_from` alone; test-writes' comment read as covering the guards below it | cold-read | c054c9b1 |
| 3 | None. The Upgrading line run on a scratch brain at this tree's head with the old schema applied by hand: a role granted `EXECUTE` before keeps it under a plain `--grant --groups community` and loses it under `--exact`; the old README's Rollback block and the `DROP FUNCTION` leave none of the schema's two columns, two constraints, index and two functions, and all of 025's (two columns, two constraints, two indexes, two functions); `migrate.ts --dry-run` exits 0 after. The rollback's array constraint is `thoughts_derived_from_is_array_check`, not 025's `thoughts_derived_from_is_array`. The seven open PRs sharing a file with this one (SMD-4446's stack, OB1 PRs 895–901) touch none of its hunks | run-it, cold-read | — |

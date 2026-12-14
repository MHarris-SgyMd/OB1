# 621. `integrations/entity-extraction-worker` retires, with wiki-compiler's phase that triggered it — the brain's own extract pass writes its entities (SMD-3319)

**What changed** (PR 1).
- **Deleted:** `integrations/entity-extraction-worker/`, one of the six files left on `compat/supabase-sql` (SMD-3216).
- **Its suite rows:** `integrations/test-auth.ts` loses its `SERVERS` row, its Host-header row and the `ENTITY_EXTRACTION_WORKER_URL` scrub, and `SMART_INGEST_URL`'s with it, which no server left reads since SMD-2690. It had no `integrations/test-writes.ts` row.
- **wiki-compiler** (`recipes/wiki-compiler/compile-wiki.mjs`) loses its first phase, which POSTed to the worker. `--require-extraction` now stops it, in words naming this ticket; `--skip-extraction` and `--extract-limit` (its value consumed) are ignored with a warning, so a schedule copied from the old README runs on. Its version is 1.1.0. Its README drops the phase and the worker's settings.
- **Records:** `docs/vendored-disposition.md`'s row and rollup (keep 65, remove 22), `docs/brain-coordinator.md`'s task row (its "Measured" table stays as measured), the root README's row, and `primitives/deploy-remote-mcp`'s server table. That primitive's Step 1 named `schemas/knowledge-graph`, which never existed here, for the workers' tables; it now names `schemas/entity-extraction`'s `consolidation_log` for the consolidation workers.
- **Pointers to it:** `schemas/entity-extraction`'s README and schema comment, the entity-wiki, wiki-compiler, brain-health-monitoring and typed-edge-classifier recipes, the disposition doc's entity-extraction, entity-wiki and wiki-compiler rows, and a comment in `server-portable/entities.ts` now say it retired, and that on a stack brain only 016's `thought_entities` is filled (by the extract pass, keyed to `ob1_entities`), the community `entities` and `edges` that entity-wiki joins staying empty (typed-edge-classifier samples `thought_entities` alone). The consolidation workers' README and headers named `schemas/knowledge-graph` too; they now name `schemas/entity-extraction`.

**Outside the version contract.** The worker is vendored code and wiki-compiler a vendored recipe, so this is a minor with an upgrade line (MAINTAINING.md, "Versioning").

**Why** (decided 2026-10-22, SMD-3216). `db/extract-entities.ts` is the brain's extractor, writing 016's `ob1_entities`. The worker's schema's `thought_entities` (a BIGINT key to its own `entities`) clashes with 016's (a uuid key to `ob1_entities`), and neither dogfood brain has its tables.

**Not here.**
- **`schemas/entity-extraction` stays.** Its queue now has no consumer in this repository, and entity-wiki still reads its tables; the consolidation workers log to its `consolidation_log`. Its fate goes with those recipes (SMD-2143, SMD-2141) and the workers' port (this ticket's later PRs).
- **`integrations/_shared/auth.ts` stays.** The worker was its last server importer (test-auth imports it), but the Slack and Telegram READMEs' sample servers import it (SMD-2101), and test-auth holds it byte-for-byte to `server-portable/auth.ts`.
- **bio and metadata-norm**, this ticket's other half, wait on the maintainer's choice between plugin tasks (rescoped 2026-10-28, SMD-3215 step 4) and an interim port.

**Review passes.**

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | PR 1: docs the literal grep missed still described the worker ("entity worker", "extraction worker": the disposition doc's three rows, wiki-compiler's metadata and outputs, brain-health-monitoring's coverage line, entity-wiki's banner, the schema's README and comment); "nothing fills `thought_entities`" was false, 016's is the extract pass's; test-auth's comment called `SMART_INGEST_URL` a server's knob, none reads it; the consolidation workers named the nonexistent `schemas/knowledge-graph` the primitive now says they don't | cold read | cd2e70b7 |
| 2 | PR 1: pass 1's own new sentences, fact-checked: typed-edge-classifier reads `thought_entities` alone, not `entities`/`edges`; entity-wiki cannot run on a stack brain (no PostgREST) rather than finding nothing; the entity pages write `entities.metadata`; test-auth still imports `_shared/auth.ts`; `coverage_pct` stays near 0; atomizer and authorship-edges also insert into `entities` (as PostgREST clients) | fact-check | 3b78c4a5 |
| 3 | PR 1: `--skip-extraction` (in the old README's cron examples) and `--extract-limit` failed a run though they ask for what now always happens (now ignored with a warning; `--require-extraction` still stops it); wiki-compiler's version unbumped; `docs/brain-coordinator.md` counted three integrations on the shim | regression review | 3d6749ef |

# 623. `recipes/adaptive-capture-classification` becomes the `adaptive-capture` plugin, its model the brain's and its capture the core's (SMD-3320)

SMD-3320 ports the three vendored recipes left on `compat/supabase-sql` (SMD-3216). It is three PRs, decided 2026-12-01: PR 1 is this one; PR 2 folds schema-aware-routing into `plugins/professional-crm`; PR 3 makes editorial-policy's auditor a REST client once SMD-4769 widens capture's metadata.

**What changed** (PR 1).
- **The plugin.** `plugins/adaptive-capture/`, registered in `plugins/registry.ts` and listed in `plugins/README.md`. Its two tables are in `001_adaptive_capture.sql`, with no foreign key into the core.
  - **`classify`** (capture). Its input is a text, the person's context, an optional type the caller already knows, and an optional trust. The brain's classifier model, through `ctx.model.chat`, returns a type (one of the recipe's eight), a title, up to three tags, a project, a due date and its confidence out of 10. Any field out of shape is replaced, as the recipe did.
    - Below 9 it asks again, and when the two answers' types differ the confidence is multiplied by 0.6.
    - It records an outcome holding the text, and says whether the type's threshold (0.75 to start) lets the caller file the text at once.
    - A text or context the brain's sensitivity patterns read as restricted is refused `RESTRICTED_CONTENT` before any model sees it.
    - Both are wrapped in `<capture>` and `<context>` tags, each tag inside them defanged.
    - The model's refusals answer `PROVIDER_UNAVAILABLE` (503), `CLASSIFY_REFUSED` (the egress gate) or `CLASSIFY_FAILED`.
  - **`complete`** (capture). It takes the outcome first, under a 300 s lease. An accepted outcome's text is captured through `capture_thought` as the caller, with:
    - `source: adaptive-capture`;
    - six metadata keys: `classified_type`, `title`, `tags`, `project`, `due_date` and `confidence`;
    - the declared trust;
    - for a key that can read, the outcome's random `client_key`, so a completion retried after its capture landed captures once. The core takes none from a capture-only key.

    The type's threshold then moves 0.02 within 0.50 to 0.95, in one statement, unless the caller named the type (`hint_type`): the classifier chose nothing, so nothing moves. A second completion answers the first's (`already`); one while the first runs is `OUTCOME_BUSY` (409) and runs nothing; another key's (by name and agent id) is `NO_SUCH_OUTCOME`. The take carries a token: a give-back and the completion touch only the claim the call holds, a fault gives it back, and a capture that outlasts the unrenewed lease and loses the outcome is answered `OUTCOME_TAKEN` with the thought it captured, or `already` when the outcome records that thought. Agent ids are compared when both calls know them. A capture the core refuses gives the outcome back, its text kept.
  - **`thresholds`** (read): each type's threshold, samples, and outcomes classified, accepted, declined and open.
- **The recipe's behaviour that changes.**
  - The thought is the text as written, not the classifier's title, which the recipe captured in its place, losing the words.
  - The classifier's type is `classified_type`, since the core owns `metadata.type`.
  - The model is the brain's. The recipe called OpenRouter with a model each call chose. With one model there is nothing to compare, so `ab_comparisons` goes (the maintainer's call, 2026-12-01, over a database of its own).
  - `correction_learnings` goes: the recipe's README described a spell-correction layer its code never built.
- **What goes.**
  - `recipes/adaptive-capture-classification/`.
  - `db/config.mjs`'s `recipes` group loses its four tables, as does `db/README.md`'s row. It was the group's one set granted three verbs, so test-schema [50] counts 23 objects, 9 tables, all of them four-verb.
  - `CONTRIB_SCHEMA_FILES` loses its schema, and test-live [18] counts 5 files.
  - test-writes loses its text check, and check-consistency its three name exceptions.
  - `docs/vendored-disposition.md`'s row records the move.
- **Tests.** `server-portable/test-plugin-ports.ts` adds an `[adaptive-capture]` section. It drives every operation through both servers against a stub model, covering:
  - the gate, the second ask, a named type and an answer out of shape;
  - the wrapper and each refusal;
  - the completion's capture, its metadata and trust, and `already`;
  - another key, a capture key over MCP, and two completions at once;
  - the lease, and a refused capture given back;
  - the threshold's bounds and the counts.

**Outside the version contract.** The recipe is vendored code. Its removal, with the plugin's new routes, is a minor with an upgrade line (MAINTAINING.md, "Versioning").

**Review passes.**

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | PR 1: an impossible due date (Date.parse rolls 2026-02-31 over) or a NUL in the model's answer failed the outcome's insert with a 500 after the model calls; the lease's give-back and completion matched any claim, a fault kept it 300 s, and a capture outliving the lease answered `already`, its thought hidden (now a claim token, a give-back on fault, `OUTCOME_TAKEN` with the `thought_id`); outcomes were owned by name alone (now name and agent id); the race test passed without the claim, the core folding one text by its fingerprint (now the two overlap); the README's racing verdicts, `client_key` for every key, and a capture key's reach over the shared thresholds | cold read | 4184aa37 |
| 1 | PR 1: a confidence exactly at the threshold, and a completion ignoring its claim's token, each lived under the suite | mutant | d468056e, cf517d72 |
| 2 | PR 1, all in pass 1's code: an agent id missing at either call stranded the outcome as `NO_SUCH_OUTCOME` (ids now compared only when both are known); a lost lease whose taker recorded the very same thought answered `OUTCOME_TAKEN` with it (now `already`). Not taken, said in the README: a fault after the capture landed leaves the thought unrecorded until the same verdict comes again, and a taker that gives the outcome back leaves the first told `OUTCOME_TAKEN` while it is open | state walkthrough, mutant | c5b9385d |
| 3 | PR 1: a verdict on a type the caller named (`hint_type`) moved the classifier's threshold (now none); the capture inside `complete` is the calling key's, needing an `actor:` term under `deny`; the check-it curl needs the public API overlay; troubleshooting missed six codes; the learning loop's limits were unsaid; a forgotten text reaches the model at `classify`, which no plugin can check (SMD-4782, filed) | operator walkthrough | 3bdf87f8 |

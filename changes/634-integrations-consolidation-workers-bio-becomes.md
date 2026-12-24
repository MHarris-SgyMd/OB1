# 634. `integrations/consolidation-workers/bio` becomes `db/bio-profile.ts`, a stopgap port onto the brain's own scripts, off the SQL shim (SMD-3319)

PR 2 of SMD-3319.

SMD-3319 takes the vendored workers off `compat/supabase-sql` (SMD-3216). PR 1 retired the entity-extraction worker (PR 1's record, `smd-3319.md`). The maintainer decided on 2026-12-03 to give the two consolidation workers a stopgap port to `db/` now, rather than wait for the coordinator's plugin tasks (SMD-3215 step 4), which remain the plan:
- PR 2, this one, ports bio to `db/bio-profile.ts`.
- PR 3 ports metadata-norm to `db/` for imported rows, and removes `integrations/consolidation-workers/`.

**What changed** (PR 2).
- **`db/bio-profile.ts`** (new). One run writes one subject's profile (`--name`, else `self`), or prints it (`--dry-run`). Its flags go through `db/cli.ts` and its connection through `openSql` and `closeThenExit`.
  - **Sources.** It reads the newest 20 rows of each kind that no pass wrote (`metadata.generated_by` unset):
    - person notes;
    - decisions: the extractor's `type_raw`, or an import's `type`;
    - the last 90 days' journals.

    A type is matched in any case, leading and trailing spaces trimmed. With `--name`, only rows that name the subject are read. The sources are taken newest first, each once, at most 50.

    **Every decision is a source** (the maintainer's call). The recipe kept only decisions of importance 4 or more, and importance is gone (SMD-3661).
  - **Held back: restricted rows only** (the maintainer's call; `weekly-digest.ts` also holds back personal rows). A row is restricted by:
    - `metadata.sensitivity_tier`;
    - the enhanced-thoughts column, where it is readable (the script refuses when the column is there but unreadable);
    - the brain's sensitivity patterns over its whole text.
  - **The model** is asked through `providerCall`, so the egress gate judges it:
    - Each source sent, and the previous profile, is judged as a subject of the new kind `profile`, with its own metadata and the worker key as its actor.
    - Each row is judged first, as lint-sweep's Tier 3 judges its rows: on what the prompt carries of it and on its whole text, so a writer's marker anywhere in a thought is the thought's. A refused row is left out and the rest go. With every source refused, nothing is sent and the run exits 1.
    - The previous profile goes only when the patterns and the gate allow it, and none of the sources it was written from is now restricted, deleted, forgotten or refused by the gate (judged as a source is, on its whole text and what a prompt carries of it), since it summarizes them. Its `derived_from` names every source its text carries: a refinement keeps the previous profile's sources beside its own, up to 1,000, past which the profile is rewritten from the run's sources alone. A forgotten source is read from `thought_forgotten`'s ledger, since `forget_thought` takes its id out of `derived_from`; a rewrite from the sources alone, past the cap included, records the ledger rows it left behind (`metadata.forgotten_cleared`). A profile tiered restricted itself (by a person, or by `backfill-metadata.ts` rating its own text) is left as it is: nothing sent or written, exit 0; deleting it lets a run write it afresh. Held back as restricted, the profile is rewritten from the sources alone; with no source left, nothing is written and the run exits 1, saying the profile still carries what it was written from. Held back by the gate alone, on its own text or a source's, it is kept and the run exits 1, since a rewrite without it would drop what it holds.
    - The advice where a run is refused names `actor:<key name>`, and says that a `source:` or `type:` term reads each row's own metadata. The "left out" lines count each kind.
    - Transient faults are retried.
    - The sources and the previous profile go in two envelopes that the prompt calls data. A closing tag inside an envelope is softened.
    - Days come from the store's `isoDay`: `undated` when there is none, and a sentinel kept whole (SMD-2379).
  - **The write.** The profile is found by the recipe's discriminator (`generated_by: consolidation-bio`, `artifact_type: biographical_profile`, `subject` in any case), so a profile the worker wrote is the one rewritten. The write looks it up again under a transaction lock on the subject. A profile written, changed or deleted while the model ran was never judged by the run, so nothing is written and the run exits 1, asking to be run again; two runs at once write one profile. A text another thought already holds is refused, rather than captured into that thought.
    - It is rewritten through `update_thought`, or captured through `upsert_thought` when there is none.
    - Its fields: `derived_from` its sources, trust `agent` (declared on a rewrite too, capped at the key's kind), the worker key as its actor, and this script as the door.
    - On a brain with `schemas/enhanced-thoughts`, its `type` column is left to `backfill_thought_types()` and its `source_type` column unset, as every core write leaves them. The worker set them, and `importance`, by a raw write.
    - The database URL is the authority, as for every `db/` script: a read-scoped worker key names the writer and writes, where the worker took only a dry run from it.
    - Its vector comes from the brain's embedder, under the capture gate. If that gate refuses, or the embedder fails, the profile is written without a vector, and the vector mender fills it in once the provider answers and the gate allows it. A write that throws, or a `sensitivity_tier` column the role may not read, is said in a line, not a stack.
  - **`consolidation_log`** (the maintainer's call). Where `schemas/entity-extraction`'s table exists, the script also writes the recipe's row there. A failure to write it is reported, and the profile stands.
- **`server-portable/egress.ts`**: `EgressSubject.kind` gains `profile`. No rule reads a kind other than `plugin`.
- **What goes.**
  - `integrations/consolidation-workers/bio/`.
  - test-auth's two bio rows.
  - test-writes' bio drive, its stub branch and its spells. Its SMD-1228, SMD-1524 and SMD-1544 ledgers keep their places for PR 3.
- **Records updated.**
  - db/README has a new section, "The bio profile".
  - The consolidation workers' README and `metadata.json` (2.0.0) now describe metadata-norm alone.
  - These now say where bio went: the disposition doc's row, the coordinator ADR's status lines, the deploy primitive's table, the shim README's example, and `backfill-metadata.ts`'s list of readers.
- **Tests.** test-live [52], in the `sweep` shard, drives the script against a stub chat and embedding endpoint, as deployed. It checks:
  - the deny refusal, which sends nothing;
  - a name with LIKE's `_`, which finds nothing;
  - a term that releases the person notes alone: they go, and the decisions and journals are left out;
  - a deny marker past what the prompt carries of a row, which keeps the row on the box;
  - a dry run, which writes nothing;
  - the prompt: it carries a person note, the decisions (one typed `" Decision "`), a recent journal, a personal-tier row and a row of two kinds once, newest first, and leaves out a note, a decision and a journal restricted by key, column or pattern, an old journal, a pass's own row and another subject's;
  - undated and `infinity` days;
  - both envelopes' closing tags softened, in a source and in the previous profile;
  - the first write: vector, metadata, `derived_from`, trust, actor and door;
  - the rewrite in place, as an operator key, its trust still `agent`;
  - the `consolidation_log` row once the table exists;
  - the previous profile held back by the patterns, a source restricted since and a source deleted since; kept, the run failing, when the gate refuses it or one of its sources; left as it is, exit 0, when it is tiered restricted;
  - a profile carrying more than 1,000 sources, rewritten from the run's sources alone, recording the forget it left behind, and sent by the next run;
  - a source of the profile whose allow marker lies past what a prompt carries of it, which keeps the profile on the box;
  - a refinement keeping a source that left the window, whose later restriction holds the profile back;
  - the subject in another case finding its profile;
  - a profile written, or changed, while a run waits on its model: nothing written, run again, one profile kept;
  - a source forgotten since, which holds the previous profile back until a rewrite from the sources alone records it;
  - a profile whose only source is restricted since, which the run does not claim to rewrite;
  - a model text another thought holds, refused;
  - the embedding refused by a marker in the new text, and the embedder failing: the profile rewritten without a vector;
  - `self`, with no previous profile of its own.

**Outside the version contract.** The worker is vendored code. Its move to a `db/` script is a minor change with an upgrade line (MAINTAINING.md, "Versioning").

**Not here.**
- **metadata-norm** and the rest of `integrations/consolidation-workers/` (`_shared`, `sync-auth`'s entry, its suite rows, the `consolidation_log` sidecar) go in PR 3.
- **The shim's comments** naming the bio worker as the reason for a feature stay until the shim goes (SMD-3216 Work 3).
- **Untested, among others:** the 80,000-character cut (no fixture fills it; `derived_from` names the sources sent, and the cold read checked `used` by hand); a profile deleted while the model ran; a run that fails after the store's commit; an unreadable forget ledger or `sensitivity_tier` column; `update_thought` refusing; a `consolidation_log` insert failing; a transient retry; a `%` in a name; a thought reinstated and forgotten again (the ledger-row record is asserted, not the reinstatement).

**Review passes.**

| pass | finding | caught | fix |
| -- | -- | -- | -- |
| 1 | PR 2: the previous profile was judged by the patterns alone, never its tier or the sources it summarizes; the gate read each source's first 2,000 characters, so a deny marker past them let the row go; a rewrite declared no trust and took an operator key's kind; one refused row refused the whole profile; `type_raw` and `type` matched in one case only; test-live [52] dropped a `consolidation_log` it had not made; docs said test-writes drove bio and the port wrote "the same" profile; mutants: thirteen of 32 survived (restricted decisions and journals, the previous profile's escaping, patterns and gate, LIKE's wildcards, order, a row of two kinds, the embedding refused, trust), each now asserted but the 80,000-character cut | cold read, mutants | ccafe231 |
| 2 | PR 2, an operator's walk on a fresh brain: a profile whose only source turned restricted was said to be rewritten and kept, its restricted text in it; a narrow allow term rewrote a seven-source profile from one, dropping its vector, and always discarded a profile the worker wrote (no source or type); the refusal advice steered to `type:` terms, which miss the extractor's decisions and journals; two runs at once wrote two canonical profiles; `--name` in another case started a second profile; an unclassified key's trust null, a read-scoped key's writes, the model settings and `source_type` undocumented | operator walk, mutants | e0faa135 |
| 3 | PR 2, passes 1 and 2 read cold: a source removed by `forget_thought` left the previous profile clean (forget strips `derived_from`); a profile written meanwhile was rewritten under the lock unjudged, bringing back pass 2's narrow-term overwrite; [52]'s embedding test passed only because a source was deleted before it, and its content check was already true; an embedding failure or a write that threw ended in a stack trace; a capture of a text another thought held merged into that thought; a dry run said "rewritten"; a run with every source held said "no source thoughts"; a run in another case renamed the stored subject | cold read, mutants | c8b447f1 |
| 4 | PR 2, the whole file read cold: a refinement's `derived_from` named only that run's sources, so a source the previous text carried that left the window (and its later restriction or forget) went unseen; the forget ledger's cutoff compared the script's clock with the database's; a profile tiered restricted was rebuilt from each run's sources alone, forever; the ledger read had no guard; a failure after the store's commit said "nothing was written" | cold read, mutants | 970acc35 |
| 5 | PR 2, an adversarial read of pass 4 and a fact-check of every document: the run's advice to mark a stranded profile restricted made every later run fail (pass 4's refusal), as did backfill-metadata's tier; a refined profile was sent though the gate now refused one of its sources; forgets were cleared by the thought's id, so a reinstated thought forgotten again was passed over; `derived_from` grew without a bound (7,300 ids a year for "self"); docs: the exits line, "any case and spacing", the mender's promise, the envelopes, the upgrade line's keys, stale comments and plurals | adversarial read, fact-check, mutants | 68e9f66e |
| 6 | PR 2, pass 5's changes read: a rewrite past the cap skipped the forget ledger, so its forgets stayed uncleared and the next run threw the clean profile away, or failed advising its deletion; a profile's sources were judged by the gate on their whole text alone, so an allow marker past the first 2,000 characters let the profile out with a source refused as a source; the cap message printed the profile's count alone; a profile `backfill-metadata.ts` tiers stays frozen (pass 5's trade, now documented) | regression read, mutants | 344971da |
| tidy | PR 2: removing test-writes' bio block took the next section's rule and its `[the files say what this test assumes]` header with it, so every text guard printed under the auditor's; a [52] label said "only source" for a profile carrying two | tidy read | c170c971 |

**Tidied while the files were open.** Two tidy readers by slice: 14 comment items (the code byte-identical once comments are dropped) and 7 wording items (every code span, number, ticket id and table row kept).

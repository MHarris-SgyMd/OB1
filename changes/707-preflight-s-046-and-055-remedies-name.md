# 707. Preflight's 046 and 055 remedies name the refusal trigger's last definer, and the audit events check says when the gate refuses every forget (SMD-5098)

**What changed.**

- **`server-portable/preflight.ts`, the remedies:**
  - **The 046 remedy** is now: 046, then 055 and 060, then 073, 080 and 148, then 139 and 144. 073, 080 and 148 are named where 073's `ob1_declared_trust` stands and the ledger, where this role can read it, records 073: 073's guard refuses a hand apply on a brain before 061, and 080's and 148's need 073. `THEN_055` had said "055 last defines the refusal trigger and 060 … the three write functions 046 also holds". In fact 139 last defines the refusal trigger, 080 `upsert_thought` and 148 `update_thought`, and 046 holds no `delete_thought`.
  - **The 055 remedy** is now: 055, then 060, then 073, 080 and 148, then 139 and 144. The 073 sentence gives one more reason here: 073 last defines the three stamp functions that 055 also holds, and 055's versions write no trust.
  - **139 and 144 are named by what the schema holds:** 139's `thought_forgotten` table and 144's renamed `ob1_forget_thought_body`. `APPLY_067_PARTS` names 151 by the parts' table the same way. On a brain before 139, 139's guard would refuse a hand apply, and an unread ledger can't say which brain it is. Without 144's body, 139 is named alone.
  - **Read from the catalogs:** the table (a table, not a view of that name) and the functions are looked up in `pg_class` and `pg_proc`. A first draft used `to_regclass` and `to_regprocedure`, which raise for a role with no USAGE on `public`. That cut the run short before the rows test-preflight's USAGE case asserts.
  - **Why 144 follows 139:** 139 holds `forget_thought` and `ob1_forgetting`, which 144 last defines. 144's `forget_thought` is a wrapper run as its owner, and its `ob1_forgetting` reads the setting through a cast that can't raise. 139 applied alone puts back a forget that runs as its caller, and a reading that raised 22P02 on an empty setting in every guard that asks. 144 is written to run again after 139.
  - **"(bun migrate.ts --reapply runs every file in order)"** now appears once, at the end of a chain. The 061 and 073 remedies print as before, and so does the 060 remedy unless the gate is behind.
- **`server-portable/preflight.ts`, the audit events check:** added here on the maintainer's word, after the Verify below found the gap.
  - Where 139's table stands, the check reads whether the refusal trigger carries 139's sentinel (`ob1:audit-amend-redacts-forgotten-only`). Where it doesn't, every finding the row gives once 046's sentinel stands says that every forget fails, and a row that was ok warns. The row's earlier arms, where the trigger is from before 046, give the 046 remedy, which names 139 and 144.
  - 055 re-applied by hand reads as a brain before 060, and 060 holds no refusal trigger. So while the gate is behind, the 060 remedy names 139 and 144 after the writers.
- **`db/README.md`:** 139's section says that 008, 046 or 055 re-applied by hand puts back a gate under which every forget fails, and that preflight's row names it.
- **`db/test-schema.ts` [31]:** `thought_audit_refuse_mutation` joins `REMEDIED`, and the comment drops its note on the stale remedy.
- **`server-portable/test-preflight.ts` [5]:**
  - Each remedy's files are asserted by number, in order:
    - the 046 remedy with no ledger;
    - the 046 remedy under a ledger that stops at 060;
    - the 055 remedy with no ledger, under a ledger that stops at 060, without 144's body, without 139's table, and without 073's `ob1_declared_trust`.
  - The row's gate clause is asserted after 046 is re-applied, after 055 is, and on the census and payload lines with the gate alone stale. 060's remedy is asserted to name 139 and 144, and the census and payload remedies to name them after their passes.
  - The brain from before 046 is restored by applying its remedy's files one at a time, in the remedy's order. The refusal trigger is then 139's, and `forget_thought` runs as its owner.
  - With every body shipped but 055's gate, the row warns and names 139 then 144. Once those are applied, it is ok.
  - Eight restores that follow a re-apply of 046 or 055 now end with 139 and 144. They used to leave 055's gate, which the check now reports.

**Verify (the ticket's).** On a scratch Postgres 16 with pgvector 0.8.6, at main 8e982f103 plus this change, and run again at review pass 3's head with the same results:
1. Migrate a brain whole and plant three thoughts.
2. Re-apply one file by hand, with no ledger, and try a forget.
3. Read the audit events remedy from a real preflight run, and apply its files one at a time in its order.
4. Forget again.

| Re-applied by hand | Forget after it | The remedy's files, in order | Gate after | Forget after |
|---|---|---|---|---|
| 025 | ok (025 holds no gate) | 046 055 060 073 080 148 139 144 | 139's | ok |
| 046 | refused: "thought_audit is append-only: UPDATE is not permitted" | 055 060 073 080 148 139 144 | 139's | ok |
| 055 | refused, the same | 060 073 080 148 139 144 | 139's | ok |

The controls, applied the same way, each leave 055's gate, and the forget is refused:
- the old 046 remedy's files after 025 (046, 055 and 060);
- the old 055 remedy's files after 046 (055 and 060);
- the 060 remedy's files after 055, before the gate check (060, 073, 080 and 148).

**Mutants.** Six were run against test-preflight's first shard, each on a fresh database, and all six were killed:
- the 046 chain without 139 and 144 (2 rows failed);
- the 055 chain without them (3);
- the 060 remedy ignoring the gate (1);
- no gate check (3);
- 144 never named (5);
- the gate-only warning left ok (1).

Review pass 1 added four more, all killed:
- the census line without the gate clause (1);
- the census remedy without 139 (1);
- the 046 chain naming 073 whatever the ledger (1);
- 073's files named whatever the schema (1).

Review pass 2 added one, killed: the 060 remedy's gate arm without the stamps' reason (1).

Review pass 3 added two, both killed: the payload line without the gate clause (1), and the payload remedy without 139 (1).

**Runs.**
- test-preflight's first shard, on the same scratch Postgres: 470 assertions, all passing (review pass 3's head).
- Its rest shard, on the same scratch Postgres: 740, all passing (review pass 2's head; review pass 3 changed no code the rest shard runs).
- test-schema at the default width, on its own PGlite: 3,948, all passing, with [31] reading 19 functions and "none off" (the first commit's head; [31] reads only whether preflight names 139's file).
- `db/test-search-path.ts`, on its own database in the same scratch Postgres: 35, all passing (review pass 4). It runs preflight as a role with no USAGE on `public`, among other cases.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Under an unread ledger, the 055 remedy on a brain at 053 named 073, 080 and 148, whose guards refuse there: 073 was picked by the ledger alone | cold-read | 073's files are named where 073's `ob1_declared_trust` stands too; a case without it |
| 1 | A restore in a later section re-applied 046 and 055 and left 055's gate, though a comment said each such restore ends with 139 and 144 | cold-read | 139 and 144 added; eight restores now |
| 1 | The census arm with the gate behind, and the 046 chain under a ledger before 073, had no case | cold-read | a census case with the gate alone stale, and a 046 case under a ledger at 060 |
| 1 | The reasons left out `ob1_forgetting`, which 144 last defines and whose 139 body raised 22P02 on an empty setting, and 008, which holds the refusal trigger too | cold-read | both named |
| 1 | The record said every finding of the row names the gate; the arms before 046's sentinel give the 046 remedy instead | cold-read | said which arms |
| 1 | `THEN_139`'s comment said the ledger decides 144, and `THEN_055`'s said it decides both tails | cold-read | said: 073 by the ledger and the schema, 139 and 144 by the schema |
| 1 | `has139` matched any relation named `thought_forgotten` | cold-read | a table only |
| 2 | The 060 remedy, given while the gate is behind, named 073 for the writers alone. The cause there is 055 re-applied, which had put its stamp functions back too | run-it | the 073 sentence as after 055, asserted on the case after 055 |
| 3 | db/README's 139 section said nothing of a gate put back by 008, 046 or 055, or of preflight's row naming it, where 144's section says the same of its own re-apply | cold-read | a sentence in 139's section |
| 3 | The payload arm with the gate behind had no case | cold-read | a case beside the payload census |
| 3 | The record said 073 was named where "a read ledger records 073", and that the 060 remedy prints as before | cold-read | said: where the ledger can be read, it records 073; the 060 remedy as before unless the gate is behind |

Review pass 4 found nothing. It read the other CI suites that run preflight:
- test-search-path, run as above;
- test-live's [9], which asserts only preflight's exit code and the embedding contract row, and a stale gate is a warning;
- test-schema's restore check (db/test-schema.ts:7753), which asserts 139's sentinel on the shipped gate, so a later definer that dropped it fails there before preflight's check could fire on a healthy brain.

**Walked in review pass 2.** Each brain below was migrated to a stage with no ledger, had a file re-applied by hand, and then had the audit events remedy applied file by file. Its preflight rows were then compared with a control brain at the same stage:
- **At 138, with 046 re-applied:** the remedy named 055, 060, 073, 080 and 148, and every row matched the control.
- **At 075, with 046 or 055 re-applied:** every row matched the control except atomic capture. That row now reads shipped, because `THEN_073` names 080 and 148 on a brain before them (see Not changed).
- **At 053, with 046 re-applied:** the remedy named 055 and 060 alone. This brain is genuinely before 055, so the remedy moves it on to 060, as it did before this change.
- **Under an unread ledger:** a role with SELECT on every table but `schema_migrations` read the 055-over-060 remedy whole, with the 139 sentences before the "— or, if the ledger already records 060" clause. The catalog query answered for that role.

**Tidied while the files were open.** After the fourth pass, one reader read the branch's own lines: 15 wording items, 11 of them comments in `preflight.ts` that still described a pass's earlier shape, and one each in test-preflight, test-schema, db/README and this record. The code is the same through `Bun.Transpiler`, and the prose the same by its code spans, numbers and table rows.

**Not changed.**
- The 139-alone remedy (no body of 144's) is asserted only in the 055 chain. The gate-only, census and payload arms are tested with 144's body standing, so a mutant that always named 144 there would survive.
- While the gate is behind, every remedy that names 060 gives 055's stamps as one reason for 073. That includes the delete signature row's remedy, whose finding is 042 re-applied. The sentence is true and the files are right, but that reason is not the row's.
- No test asserts the "— or, if the ledger already records …" clause an unread ledger adds to a remedy, for these chains or any other. The clause's shape is unchanged, and review pass 2 read it by hand.
- `THEN_073` names 080 and 148 together with 073, so on a brain before them (075, say) its remedies move the two writers ahead of the brain. The migrator re-applies both in their turn. 080's and 148's bodies call nothing defined after 061, so they run there. This was already so for the 060 and 061 remedies.
- The 060 and 061 remedies still name 073 by the ledger alone. On a brain before 061, with no ledger or an unread one, they name 073, and 073's guard refuses there. Review pass 1 closed this for the 046 and 055 remedies, and for the 060 remedy while the gate is behind.
- Other remedies leave stale functions behind when their file is applied alone, for example 060 → 095's `ob1_thought_events_in_order`, 073 → 086's `backfill_thought_actors`, and 116, 117 and 134 → 139's guards. They are listed on SMD-5096.
- The fragments of earlier tickets that quote `THEN_055` are history and stay as written.

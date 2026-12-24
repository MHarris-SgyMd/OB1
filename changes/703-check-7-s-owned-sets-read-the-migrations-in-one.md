# 703. Check 7's owned sets read the migrations in one left-to-right pass — a `$tag$` in a comment hides no function after it (SMD-3330)

**What changed.** `ownedFunctionsIn` and `ownedColumnCommentsIn` each stripped a migration in three regex passes: dollar-quoted bodies, then block comments, then line comments. Both now read the text through `sqlMasked`, which blanks comments, string literals and dollar-quoted bodies in the order they open, in one pass. A `$tag$` inside a comment or a literal opens nothing, and a `--` or `/*` inside a literal or a body opens nothing. Bodies are still blanked whole, so a CREATE inside a DO block is still no definition. `sqlMasked` was check 41's own copy, fixed for the same flaw under SMD-3302. It moved from `scripts/check-consistency.ts` to `db/config.mjs`, exported and declared in `config.d.mts`, and check 41 imports it, so both readers share one masker.

**Why.** Migration 108 names "105's DO $touch$ block" in a comment at line 38. The bodies-first pass read that `$touch$` as a body's start and blanked everything up to the next `$touch$`, at line 142. That span holds 108's `CREATE OR REPLACE FUNCTION ob1_rebuild_source_gate_for_types`. On main at 56383bdc3, `ownedFunctionsIn` returned 325 functions, and a plain line-start `CREATE FUNCTION` scan of the same files found one more, that function. So check 7 let a vendored file redefine it unflagged: a scratch `docs/` file running `CREATE OR REPLACE FUNCTION ob1_rebuild_source_gate_for_types(p_types text[])` passed the checker there. SMD-3302's record named this under Not taken, and listed this ticket as its follow-up.

**Held.**
- **The reading.** Check 7's self-test reads a probe migration through both readers. In it, a header's `$t$` sits ahead of `CREATE FUNCTION a1`, a `$v$` in a literal sits ahead of `CREATE … public.c1`, and a `$c$` in a comment sits ahead of `COMMENT ON COLUMN thoughts.e1`. It also has a DO body holding `CREATE FUNCTION b1` and a comment on `thoughts.f1`, and a block comment quoting a CREATE of `d1`. The readers must own exactly `a1,c1` and `e1`.
- **The real function.** `CORE_FUNCTION_PROBES` gains `ob1_rebuild_source_gate_for_types`. That row fails unless the set read from `db/migrations/` owns the function and `coreFunctionStatement` catches its CREATE.
- **The mutant.** The three-pass strip put back in both readers fails the checker on both rows. The probe reads `b1` and `f1` (functions `b1, not a1,c1`; column comments `f1, not e1`), and the real-function row finds `ob1_rebuild_source_gate_for_types` owned by no migration.

**Measured after.** Also on 56383bdc3:
- `ownedFunctionsIn` over `db/migrations/` returns 326 functions, the line-start scan's set exactly, and `ob1_rebuild_source_gate_for_types` is last defined by 108. No other function's last definer moved, and `ownedColumnCommentsIn` still returns its four columns.
- The scratch `docs/` file is refused by check 7, naming 108 as the last definer.
- test-schema passes at both widths, 3,948 assertions each, and its [31] reads 326 owned functions.

**Not taken.** The ticket keeps to these two readers. The other readers were looked at:
- `stripSqlComments` (test-schema [10], the Supabase-isms check and check 21's `destructiveSqlIn`) already reads in one left-to-right pass. So do `maskSqlBodies` and check 39's `blankLiterals`, which both read `stripSqlComments`' output, its comments already gone.
- Check 31's `pluginSqlCode` and `coreTables` in `scripts/check-consistency.ts` read through `sqlUncommented`. It blanks comments and `'…'` strings first and knows nothing of dollar quotes; `pluginSqlCode` then marks the dollar-quoted bodies in what is left. That is the other order, not one pass: a `'` inside a dollar-quoted body opens a string that runs to the next `'`. Named here, not changed.
- `db/test-upgrade.ts` lifts 105's `DO $touch$ … $touch$;` block with a regex over the raw text. It holds while 105 names `$touch$` in no comment ahead of the block, as it does today.
- One SQL masker and one reading of what the migrations define, the wider merge, is left to a ticket of its own.

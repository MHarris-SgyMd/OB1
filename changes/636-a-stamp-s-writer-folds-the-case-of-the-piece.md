# 636. A stamp's writer folds the case of the piece it waits behind, and says an operator's refusal by kind — migration 161 carries 158's `set_work_claim_waiting` with two lines changed (SMD-4716)

**What changed.**

- **Migration 161** (`db/migrations/161_claim_waiting_kind.sql`) redefines `set_work_claim_waiting` on 158's body, its signature unchanged. The body was copied from 158's file by a script and changed in two places, each marked SMD-4716:
  - the `unchanged` check compares the piece waited behind case-folded, `lower(v_last.behind_piece) IS NOT DISTINCT FROM lower(v_bpiece)`, as the own-work check beside it already did. The stored `behind_piece` is not folded;
  - the `NOT_OPERATOR` answer gains `kind`, by 140's expression: what the registry classifies the key by its agent id, NULL where the call names no agent id or the key is unclassified. The message is as 158 worded it.
- **Its header corrects 158's**, which says twice that a session's hook stamps "at each turn". Since the maintainer's decision of 2026-12-01 the hook (1.13.0 on) stamps `work` at each prompt, never at a turn's end, and only in a worktree that holds one live claim.
- **The server** (`normaliseWaitingAnswer`, `server-portable/store.ts`) reads `kind` from the answer's field. Where the field is there the message is never read. An answer with no field is 158's writer under a server newer than its brain (mid-upgrade), and there alone the kind is still read off the end of 158's message (review pass 1). `REFUSED_NOT_OPERATOR`'s contract is unchanged.
- **`bump: minor`, not `patch`**: a fragment that ships a migration is refused a `patch` (`scripts/fragments.ts`).
- SMD-4596's record says the kind "is read off 158's message". That was true of its pull request and is left as written.

**Verification.**

- **test-schema [146]**, 14 rows: the same stamp in another case answers `stamped` then `unchanged` with one row, in either order of the two cases, the stored spelling the first one's; a stamp that says something new is still written; `kind` reads `agent` for an agent key by its id, NULL for an operator's or an agent's name alone, `ingested` for an ingested key by its id, NULL for an unclassified key and an id the registry does not hold, each the kind 140's `set_work_claim_cap` answers the same key; 59 other calls answer the same text on 161's body and on 158's re-applied; the restore runs 158 then 161; a re-apply is a no-op. **[143]** expects 161 as the writer's last definer by name, and restores the shipped writer after its own re-apply of 158.
- **test-upgrade [20cx]**, 6 rows: at 160 the second stamp is written and the answer has no `kind`; 161 is refused by name without 158's lease helper or its table, the writer left as it was; applied, the stamps standing are kept and both behaviours hold; a re-apply is a no-op.
- **The server.** test-server [33d]: the kind from the field under a reworded message, and from 158's message where the answer has no field. test-store-sql [20c]: `agent` read from a real database for an agent key by its id.
- **Mutants**, each held outside the tree and killed by a named row: 14 of the migration (each change dropped; the fold applied to the stored value; the fold on one side alone, either side; the piece not compared, or compared with `=`; the kind always NULL, from the name, the actor's own, or the word `unclassified`; the kind on another refusal; the message reworded; the ticket not compared) and 6 of the server, before review pass 1 (the parse put back, alone or as a fallback; the field ignored; an absent field read as `agent`; a field that is no string passed through; the kind on every answer). One more is equal by construction and survives: `kind` without 140's `CASE`, since the registry answers NULL for a NULL id.
- **`./db/ci-parity.sh`** on the first commit: 128 rows passed and one failed, `scripts/agent-runner/github-check.ts --self-check`, which this change does not touch: its "include.path" row takes `/tmp/x` for a path that holds no file, and the machine had one. CI passed that commit whole. On review pass 1's tree that row failed again, and `db/test-upgrade.ts` and the `test-live` rest shard each stopped at their 600 s limit with the machine under load; each passed when run alone, 949 of 949 and 1391 of 1391, and CI passed that commit whole too.
- `bun scripts/check-consistency.ts` and `bun run typecheck` in `server-portable` pass. `server-portable/preflight.ts` names no definer of this function in a by-hand remedy, so none moved.

**Review passes.**

| Pass | Found | Caught by | Fixed |
| -- | -- | -- | -- |
| 1 | (a) With the parse gone, a server on a brain whose writer is still 158's read every kind as null. The words for null say the key is unclassified and give the line that classifies it `operator`: an agent key that tried to park was handed it (b) The record did not say how the parity run ended | cold read | (a) an answer with no `kind` field is read off 158's message, as before this change; one with the field never is. test-server [33d] holds both, and a reworded message with no field reads null. Four mutants killed by those rows: no fallback, the message always, the fallback for a null field, the fallback for a field that is no string (b) said above |
| 2 | The record gave the first commit's parity run and not pass 1's | cold read | said under Verification |

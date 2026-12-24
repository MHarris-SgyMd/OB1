# 781. claimed_neighbours and the review list carry a claim's place, so a reader of either can tell whose a claim is: PR 3 of 3 (SMD-5193)

**What changed.**
- **`claimed_neighbours`.** Each claim of a neighbour carries `worktree`, `branch` and `session` (migration 167), null where none was recorded or on a brain before 167. The read already held them: `ob1_work_claim_json` has carried the place since 167, but `groupNeighbours` copied only six named fields out of each claim. It now keeps the place when asked (`place: true`), and only `claimed_neighbours` asks. The agenda's and plan_context's neighbour notes, which share the grouping, are left as they were.
- **`review_list`.** Each row carries the same three fields. Migration 159 builds its rows by name and carries none, so the store reads them by the rows' claim ids after `review_list` answers, through the claim's row as jsonb, as `list_claims` reads them. A brain before 167 reads null, and `review_list`'s own check still says which claims table a role may not read. No migration.
- **The words.** Both answers' text quotes a claim's worktree and branch where it recorded them (`claimed by "codex" in worktree "calm-fox" on branch "me/smd-12-x" until …`), and says nothing of a place where none was recorded. The session is in the value alone.
- **The contract.** Both tools' descriptions name the fields; the REST client is regenerated; `docs/work-claims.md` and the server README say both carry the place.
- **Tests:**
  - test-server [37e]: `groupNeighbours` with and without the place, `claimed_neighbours`' value, and both answers' words;
  - test-store-sql [20d]: a review-list row carries its claim's place, and null where it recorded none;
  - test-rest-sql [17d]: through REST and MCP, a neighbour's claim carries the place its renewal recorded, null on the one that recorded none, and the MCP text quotes it.

**Why.** PR 1 (migration 167) recorded the place and PR 2 made the clients send it, but the ticket's Work item 1 names three readers: `list_claims`, `claimed_neighbours` and `review_list`. Without the last two, a session about to claim, or the maintainer reading what waits on them, still had to read ownership from the label. The maintainer chose a PR 3 for it on 2026-12-15.

**Not taken.**
- The agenda's and plan_context's neighbour notes. They share the grouping but not the ask, and plan_context's reply is held to a budget.
- A migration that rebuilds `review_list` with the place in SQL. 159's function is 383 lines, and a read beside it by claim id is the form `list_claims` already uses.

**Tidied while the files were open.** Comments the PR made untrue (the review list as one statement, a copied name as the name), the rank and the claim's place told apart in one docblock, and wording in the record and the server README. No code changed.

**Held by no row.** A failed read of the review list's place, which leaves each place null and the list standing: no role can run `review_list` (which reads each claim's whole row) yet fail to read that row as jsonb. A stub `sql` that throws on the second statement could make it; none is written.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The new docblocks were inserted under the old ones of `neighbourClaimWords` and `NeighbourClaim`, two blocks stacked over each | cold-read | The place helper sits above its own block; `NeighbourClaim`'s two are one |
| 1 | A failure of the review list's place read failed the whole list, though the place is detail beside it | cold-read | It is caught and logged, each place left null, the list standing |
| 1 | The words quoted a worktree at 80 characters and a branch at 120, so a longer branch copied from a line was a name that does not exist | cold-read | Quoted at 167's own bounds, 200 and 255, so never cut |
| 2 | The review list's place read built each claim's row as jsonb three times, once a field, where `list_claims` builds it once | cold-read | Once a claim, in a lateral join, as `list_claims` does |
| 2 | The words' comment said a name copied from the line is the name, but quoting escapes a quote mark and drops invisible marks | cold-read | It says neither is cut, and that the value, not the line, is the name to copy |
| tidy | `core/review.ts`'s header still called the list one read of 159's; the README named the agenda's note alone as leaving the place out; the words' comment left out that quoting folds white space; "Held by no row" said no suite could make the failure, which a stub `sql` could | cold-read | Each says what the code does; the stub is named, not written |

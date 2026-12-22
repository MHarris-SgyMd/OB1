# 711. The agenda's rows and plan_context's board lines name the claimed tickets near them, in PR 2 of two (SMD-4517)

PR 1 (OB1 PR 1032) built the store read, `claimedNeighbours`. Nothing called it. This PR puts its answer on the two reads that say "what next".

**What changed in PR 2.**
- **The note's read** (`server-portable/core/neighbours.ts`, new). `neighboursOf` asks `claimedNeighbours` once for a list's distinct ticket keys and groups each neighbour under the row it is near, with that neighbour's unreleased claims: holder, piece, label, live or lapsed, lease end and 158's waiting state, never a claim's id or token. The nearest come first, one link ahead of two; among the equally near, a neighbour holding a lapsed claim comes first; and a lapsed claim comes first among a neighbour's claims (the maintainer's call, 2026-12-11, review pass 3). `withNeighbours` puts the note on each row: a ticket's from the read, an open item's empty, and every row's null when the read did not answer. It never throws: out of time is `deadline`, any other failure `failed`, logged once. A list whose `claimsRead` is false is not asked (`claims_unread`), and nothing is logged.
- **The agenda** (`core/agenda.ts`) runs the read after the list is decided, beside the unreviewed marks and the log row, under a 2-second ceiling of its own on its statements (`NEIGHBOURS_CEILING_MS`; a statement timeout, it does not bound a wait for a free connection): the agenda takes no deadline, and the read's cost grows with the board's links (SMD-5120). The answer gains `neighboursUnread`, why no note was read, and, where its notes hold a live claim, `neighboursWaitingUnread`, why their claims carry no waiting state (a brain before 158, or a role without SELECT on `work_claim_waits`).
- **One deadline for PR 1's read** (`store-sql.ts`). Where 158's waiting state was remembered readable and has gone since, PR 1's read ran a second time under a fresh full timeout, and its catalog question ran outside any. Now the question runs under the deadline too (`withWaiting`'s `leftMs`), and both runs spend what is left of it: none left is a cancelled statement (57014), and with none left the question is not asked.
- **plan_context's board** (`core/plan.ts` `boardOf`) runs the same read for the 15 tickets it shows, beside their marks, in what is left of the deadline. When it does not answer, an entry in the reply's `notes` says so, `neighbours_not_read`. A waiting state not read is the entry `neighbour_waiting_not_read`, kept only where a live claim is still said once the budget has cut the board.
- **The budget.** A board line keeps one claimed neighbour and one of its claims, in the read's order (the nearest first, a lapsed claim first within a neighbour), the rest counted, and how many of the neighbours left out hold a lapsed claim (`ticketMore`'s `neighboursLapsed`): the neighbours in `ticketMore`, a neighbour's claims in its `claimsMore`, both in the `trimmed` gap. Two neighbours of two claims each, with pieces then quoted to 100 characters, took the largest reply tested from about 55,500 characters to 76,300; one of one took it to 61,500. The test's ceiling moved from 60,000 to 65,000, and the README and `plan.ts` say 61,500.
- **The words** (`render.ts`). One note per row, shared by the agenda and the board: each neighbour, how it stands to this ticket (`is blocked by this ticket`; at two links, `relates to SMD-… (settled), which relates to this ticket`), and its claims. A live claim is said with its lease end, a lapsed one as never released, and a piece is quoted to 40 characters. A claim waiting on the maintainer, or parked, says so, and says when only its week's lease reads it so ("from its lease, not a stamp"). A row says its first three neighbours and a neighbour its first two claims, the rest counted. Those counted past the ones said say how many hold a lapsed claim ("and 2 more, 1 with a lapsed claim"), and any lapsed claim, said or counted, adds that it may be work paused elsewhere. The waiting line is judged on the claims said. A read not answered is one line under the list (none where claims cannot be read: the claims line says no neighbour is noted), and so is a waiting state not read, where a live claim is said. plan_context's compact MCP value counts each shown ticket's neighbours.
- **The descriptions.** The agenda's and plan_context's tool descriptions, the README's two rows, and the REST client's generated `openapi.json` and `schema.d.ts`.
- **No migration.** PR 1's read needs nothing new.

**Why.** The ticket's work, as PR 1's decisions left it. A session asked "what next" took a ticket whose fix sat in code another session was changing: two links away, through a Done ticket. It saw that only in `git worktree list`, which another machine cannot read. A note keeps the rank as it is (the maintainer's call: a note, not a term).

**Timing** (the canary, 2026-12-11, read-only, the statement as `store-sql.ts` sends it). The canary holds no live claim, so its own read took 0.2 to 3 ms. With stable's 11 claimed tickets in its place, the read took 65 to 125 ms over the agenda's first 20 or 100 tickets, seven runs each, and found 19 notes on the 100. The agenda itself took 625 to 743 ms. The read runs beside the marks, so it adds at most its own time. Stable runs released code: its time waits for the release that carries this.

**Held.**
- **`server-portable/test-server.ts` [37c]:**
  - the read: distinct keys asked once under the deadline; notes grouped by row, claims live or lapsed with piece and waiting state; a neighbour with no claim dropped; no claim id;
  - its failures: no keys asks nothing; no time left asks nothing (`deadline`); a cancelled statement is `deadline` and unlogged; any other failure, or a cancel with no deadline of ours, is `failed` and logged;
  - the agenda: tickets alone asked, under the ceiling; the list, ranks and order the store's with the note or without; a failed read every row's note null and said once;
  - the words: one link and two, lapsed, a piece, waiting on the maintainer by a stamp and by a lease, a lapsed claim beside a live one with the paused-work hint, past two claims and past three neighbours counted;
  - a lapsed claim on a neighbour's last piece said first; a neighbour holding a lapsed claim, read second, the one the board keeps among the equally near; a waiting state not read beside lapsed claims alone no flag, no entry and no line;
  - the catalog's question not sent once the deadline is spent, over a store whose handle logs every statement; a store rejecting with no error, a failed read;
  - a live claim on the parent one link away kept ahead of a lapsed one two links away, the board's line counting the lapsed one with the hint; "and 2 more" with one or each holding a lapsed claim; the board's waiting entry gone with a live claim cut behind a lapsed one, kept with a live claim kept; the agenda's words saying no waiting line where no live claim is said;
  - a role without the claims group: nothing asked, nothing logged, every note null, the claims line saying no neighbour is noted, on the agenda and the board;
  - a waiting state not read, said beside a note holding a live claim and never without one (PR 1's record left this case to PR 2);
  - plan_context's board: the 15 shown tickets alone asked, in what is left of the deadline; a waiting state not read with no claimed neighbour is no entry; the budget's cut counted in the line, the value and the gap, a lapsed claim kept ahead of a live one; out of time, every shown note null and a note.
- **[36i]'s board rows and [37]'s largest reply tested** carry the note too. The deadline row gains the neighbours' not-read entry and line, and the largest shape gives every shown line five two-link neighbours of three claims at their longest.
- **`server-portable/test-store-sql.ts` [25]:** PR 1's read with the waiting state's grant revoked under a store that had read it: under a deadline it runs again without the state and answers the same notes, each state null, `ungranted`. Not held by a row: that the catalog's question and both runs share one deadline, which only a reading of the code holds; no row times it.
- **`server-portable/test-rest-sql.ts` [17c]**, the ticket's Verify through both doors on real Postgres:
  - the measured case (A relates to Done B, claimed C relates to B) names C's claim and the link through B on A's agenda row and plan_context board line, over REST and MCP alike;
  - a ticket with no neighbour, and one whose neighbour's claim was released, carry none;
  - a lapsed claim is said as lapsed;
  - releasing C's claim drops the note and moves no row.
- **Mutants:** thirty-two, each failing test-server:
  - the agenda's ceiling dropped;
  - the guard for a neighbour with no claim dropped;
  - open items asked;
  - a read not answered left empty, not null;
  - a cancelled statement read as failed;
  - a lapsed claim said as live;
  - a neighbour's cut claims uncounted;
  - the board's neighbours unsliced;
  - the board's waiting note said with no note;
  - the board's read with no deadline;
  - the agenda's not-read line dropped;
  - the waiting line said with no note;
  - the two-link path said as one link;
  - the board's cut claims left out of the gap;
  - since review pass 1: a lease's waiting state unsaid; the paused-work hint only where every claim lapsed; the read asked without the claims group, on the agenda and on the board (two); that case said as a failed read; the agenda's waiting flag set with no note;
  - since review pass 2: neighbours in the read's order, not a lapsed claim's holder first; claims in piece order; the agenda's flag, the board's entry and the words' line each beside any note, not a live claim's (three);
  - since review pass 3: a lapsed claim's holder first however far; the ones counted not saying a lapsed claim; the board not counting its cut neighbours' lapsed claims; the board's waiting entry judged before the budget; the words' waiting line judged on every claim, not those said;
  - since review pass 4: the catalog's question sent with the deadline spent (held by a row over a store whose handle logs every statement); a store's bare rejection read for its message.

  Pass 1's mutant of the budget's own lapsed-first cut went with that cut, which the read's order replaced.

  A mutant of the words' own rule for a waiting state flagged beside no note survived once both producers stopped flagging one; a row on a hand-built value now holds it. Not run as a mutant: that the catalog's question and PR 1's two runs share one deadline, which no row times.
- **Suites:** test-server (1939), test-store-sql (358), test-rest-sql (651), test-rest (848), test-mcp (436), the REST client's test (230), the typecheck and the consistency checker pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | plan_context's budget kept a neighbour's first claim by piece order, so a lapsed claim on a later piece went unsaid, where the ticket's rule is that one is said | walkthrough | A lapsed claim kept ahead of a live one |
| 1 | PR 1's read, now under the agenda's ceiling and plan_context's deadline, ran its catalog question outside any timeout and its retry under a fresh full one: up to twice the deadline | cold-read, walkthrough | One deadline for the question and both runs; the retry path held on real Postgres |
| 1 | A claim whose week's lease alone reads it as waiting on the maintainer, as every open PR's does, was said as if a stamp said so | cold-read, walkthrough | "(from its lease, not a stamp)", as the claimed label says it |
| 1 | The paused-work hint came only where every claim of a neighbour had lapsed, not beside a lapsed claim next to a live one | cold-read, walkthrough | Beside any lapsed claim said |
| 1 | On a role without the claims group every agenda call logged a failed read, and the reply said the read failed beside the line that already says why | cold-read, walkthrough | Not asked there; the claims line says no neighbour is noted |
| 1 | The trimmed gap called neighbours and their claims blockers or holders; the agenda flagged a waiting state not read with no note; a comment named the wrong file; two timings disagreed; [17c] could leave a claim behind | cold-read, walkthrough | Each worded or fixed |
| 2 | A lapsed claim could still go unsaid: the agenda's words said a neighbour's first two claims in piece order, and the board's budget kept its first neighbour in the read's order, a lapsed claim on a later piece or neighbour past them | cold-read | The read lists a neighbour holding a lapsed claim first, and a lapsed claim first in one |
| 2 | Pass 1's one deadline still left the catalog's question unbounded, though the words said it was bounded | cold-read | The question runs under what is left of the deadline |
| 2 | A waiting state not read was flagged beside lapsed claims alone, whose state is never said | cold-read | Flagged only where a live claim is noted |
| 2 | [17c]'s claims were made before its cleanup opened | cold-read | Each claim kept for the cleanup as it is made |
| 2 | The 76,300 figure did not reproduce (72,800 today; it was measured with pieces quoted to 100); two comments left out `claims_unread`; the budget's comment said every label is quoted to 80; the waiting line left out parked; "note" named both the field and a `notes` entry; "past the first few" meant past 15 | cold-read | Each worded |
| 3 | The board's waiting entry was judged on the read before the budget cut it, the words after: a live claim cut behind a lapsed one left the entry in the value and no line in the text; the agenda's line was judged on every claim, not those said | cold-read, walkthrough | The entry judged after the budget; the line on the claims said |
| 3 | Pass 2's lapsed-first-however-far order put a paused claim two links away ahead of a live claim on the ticket's parent, which the board then cut to "and 1 more" | walkthrough | The maintainer's call: the nearest first, a lapsed claim first among the equally near, and the ones counted say how many hold a lapsed claim |
| 3 | The catalog's question was still sent with the deadline spent (underCeiling raises a timeout to 1 ms); the claims-unread answer was one shared object; the agenda's description said every ticket carries the note, where only `items` do; three comments still said "beside a note" | cold-read, walkthrough | Not asked when spent; a fresh answer each call; "each listed ticket"; worded |
| 4 | Two comments and plan_context's description still gave pass 2's order or left out that the waiting entry needs a live claim still said after the budget; an agenda comment said it judged its flag as plan_context does; neither description said how the neighbours are ordered | cold-read, walkthrough | Worded, the order in both descriptions |
| 4 | Pass 3's fix, the catalog's question not sent once the deadline is spent, was held by no row | walkthrough | A row over a store whose handle logs every statement |
| 4 | The agenda's ceiling bounds the statements, not a wait for a pool connection, though its comment read as a bound on the whole read; a store rejecting with no error object made the read throw; [25]'s role was made before its cleanup opened | cold-read | Said so; the message read guarded; the cleanup opened first |

**Tidied while the files were open.** After four passes, two readers by slice: 24 comment items in the sources (stale shapes from passes 1 to 3, a cap named wrongly, wraps), and 29 in the tests' comments and labels, this record and a README row ("note" kept for the field, "entry" for a `notes` entry; old shapes; clauses that did not parse). The sources transpile the same; test-server differs only in eleven labels. Then what the readers raised outside a tidy: a Held line still giving pass 1's rule, every suite's count in the Suites line, the grouped mutants counted, the order in the README's row, a comment naming a ceiling its row does not check, a comma the agenda's description lacked, the words' reasons typed by the core's own types, and the catalog question's deadline in its doc. Not taken from those: the words sharing `holdsLapsed` with the read, since a value from `core/neighbours.ts` would put zod in the import graph of every `db/` file that imports `render.ts` (test-server's dependency row failed on it).

**Not taken.**
- A rank term for a claimed neighbour (the ticket's Notes decide against it).
- The runner's `select.ts`: SMD-5137, which this blocks.
- A note from an older REST core behind a newer MCP server, which says nothing where the field is absent: one image, `ob1-server`, ships both.
- Stub stores without the read in sections [35], [36c] and [37]: their agenda and board calls take the read's designed fallback, every note null, and log it; those rows hold other behaviour.
- Removing [17c]'s seeded tickets after it: they sit in a project of their own, as [17]'s do, and no section reads an unscoped agenda's rows.
- One round trip for the catalog's question where 158's state cannot be read (a brain before 158, or the grant missing): it is a short transaction now, to run under the deadline.
- A cap on the agenda's value: it carries every neighbour and claim, as its `claimed` lists carry every claim; its text says the first few.

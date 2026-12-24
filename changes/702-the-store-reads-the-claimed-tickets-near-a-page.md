# 702. The store reads the claimed tickets near a page's tickets, from the claims inward, in PR 1 of two (SMD-4517)

**What changed.**
- **`claimedNeighbours(keys, { timeoutMs })`** (`server-portable/store-sql.ts`, contract in `store.ts`). For each page ticket it returns the tickets holding an unreleased claim (live, or lapsed and never released) that sit near it:
  - **one hop:** a parent/child, blocks, relates or duplicate link (a description's mention, `references`, is not followed);
  - **two hops:** over `relates_to` or `blocks` at each hop, through a settled ticket (Done, Canceled or a Duplicate) linked to at most 20 Linear keys (`NEIGHBOUR_HUB_LINKS`), counting keys the board holds no ticket for.

  At one hop a row says how the claimed ticket stands to the page's ticket: parent, child, blocks, blocked by, relates to, duplicate or original. At two it names the ticket between, how that ticket stands to the page's, and how the claimed ticket stands to it.
- **The claims** those tickets hold come back in the same statement, with 158's waiting state where it can be read, so one deadline covers the read. The answer's `waitingUnread` says why the state is absent where it could not be read, as a claims page's does. Where the state was remembered readable and has gone since, the statement runs a second time without it, so that one read can take twice its deadline.
- **A two-hop path's label** is the link that admitted it, turned round, never another link between the same two tickets. The page's keys are joined as rows, which keeps a generic plan fast.
- **Both ends of a link are read,** as `thread`'s linked tickets read them: 053's link facets on a ticket's own rows, and other tickets' rows naming it.
- **`pickClaimedNeighbours`,** a pure function, keeps one path per pair: one hop ahead of two, then the relation's order, then the ticket between that sorts first, then how that ticket stands to the page's.
- **No migration.** The server role already reads the link facets and `work_claims`.

**Why.** The maintainer's calls, at the plan stage and after review pass 1 (2026-12-11). A note naming a claim on a neighbouring ticket keeps a session off code another session is changing. The measured case was a ticket related to a Done one, which a claimed ticket also relates to. The read starts from the claims, few, rather than from the page's links, many. It is computed for the agenda's returned page, never for every candidate the agenda scores, since a note never moves a rank.

**Held.**
- **`server-portable/test-store-sql.ts` [25]** holds the measured case and a one-hop link read from the page ticket's own row. It also holds:
  - a hub of exactly 20 links that joins two tickets, and one of 21 that doesn't;
  - an open middle, a sibling under a settled parent, a parent link at either hop, a removed link and a released claim, none of which give a note;
  - a settled ticket reached by one claimed ticket over `relates_to` and by another over a parent link, which joins only the first;
  - a page ticket linked to the ticket between both as its child and by `relates_to`, whose path is labelled by the `relates_to` link;
  - a lapsed claim that counts and is said as lapsed;
  - a duplicate from both ends;
  - the claims list, with a ticket's released piece left out beside its live one and each claim's waiting state read (`waitingUnread` null);
  - no unread waiting state: that path is withWaiting's, held by the claims page's cases in section [20c], and this answer's case comes with PR 2, which reads it;
  - a 1 ms deadline that cancels the statement, its own assertion;
  - no keys.
- **`server-portable/test-server.ts` [37b]** holds the path-row reader and the pick's rules, ties included.
- **Mutants:** thirteen each fail a suite:
  - an open middle;
  - a hub of 21;
  - the claimed ticket's end of a link unread;
  - a duplicate without direction;
  - any link at the claimed ticket's hop;
  - any link at the page ticket's hop;
  - a released claim listed;
  - a released claim counted;
  - two hops ahead of one;
  - a path labelled by any link between the two tickets;
  - no last tie-break;
  - the deadline ignored;
  - the waiting state unread.

  The restriction to `relates_to` and `blocks` at the claimed ticket's hop also narrows the middles the read considers, which only saves work. A mutant of that alone changes no answer.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The forward read, a page's neighbours, found 14,652 rows for 100 keys on the canary. Its 2,000-row cap cut by key order, so agenda ranks 2–5 lost every neighbour, and it scanned every link on the board (0.5 s) | run-it | The read starts from the claimed tickets, nothing to cut; the reviewer's draft of it gave the same notes in about 130 ms, the form merged in 90–130 ms (custom plan; 108–117 ms generic, pass 2), and PR 2 times this form |
| 1 | Two hops through any settled ticket noted 55 of the agenda's top 100, every extra pair through a hub (SMD-1723 had 65 links that day, SMD-2282 91) | run-it | Two hops only through a settled ticket of at most 20 links: 23 noted; the maintainer's call |
| 1 | A duplicate link read the same from both ends | cold-read | `duplicate` and `original` |
| 1 | A deadline held each of two statements to the full ceiling | cold-read | One statement |
| 1 | Two rules held by no case: a parent link at only one hop, and a released piece beside a live one in the claims list | mutant | A case for each; the mutants fail |
| 2 | A two-hop path's label came from any link between the page ticket and the ticket between, so a second, parent link could name a path its relates_to link admitted, whichever row came first (SMD-3149 to SMD-1853 on the canary) | cold-read, run-it | The admitting link turned round; a last tie-break on that label; the paths ordered |
| 2 | Once Postgres chose the generic plan, the page's `= ANY ($1)` filter tested the array per row: 430–450 ms at 500 keys | run-it | The page's keys joined as rows: 108–117 ms |
| 2 | The claims came back without their waiting state, and nothing showed the deadline held | cold-read | Read as unreleasedClaimsOn reads it; a 1 ms deadline cancels the statement |
| 3 | The record said a two-hop row gives how the claimed ticket stands to the page's ticket; it gives how it stands to the ticket between | cold-read | Worded as the code's doc words it |
| 3 | "Any board link" and "linked to at most 20 tickets" overstated the rule: a description's mention is not followed, and the hub count takes keys the board holds no ticket for (on the canary only SMD-2273 changes side for it) | cold-read | The relations named; the count worded as Linear keys |
| 3 | The answer gave no sign when the waiting state could not be read, which PR 2's note needs, and a rare retry without it could double the deadline unsaid | cold-read | `waitingUnread` in the answer; the retry documented |
| 3 | The 1 ms deadline shared one assertion with three others, so a runner that beat it would hide which part failed | cold-read | Its own assertion |
| 3 | One mutant bullet held two mutants, the timing was quoted three ways without the form each timed, and the hub counts were undated | cold-read | Split; each time named with its form; dated |

**Tidied while the files were open.** Comments, test labels and this record, after three passes: a date said once, a doc block rewrapped, the pick's last tie-break named where its rules are listed, two assertions beside what they test, the hub limit's wording made one.

**Not taken.** Splitting each link read into two index-led arms, by the md5 issue key and by target. The read walks every live Linear link twice, about two thirds of its time on the canary. But the split measured slower on that board (59–63 ms against 35–50 ms). A board of a few hundred thousand links may differ: SMD-5120. Keying a link's ticket end by its thought's source rather than `metadata.issue`, which a write key can patch: `thread` reads links the same way, so SMD-5123 covers both.

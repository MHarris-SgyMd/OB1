# 719. One ticket's claimed neighbours as a tool and a REST route, in PR 1 of two (SMD-5137)

SMD-4517 put a claimed-neighbour note on the agenda's rows and plan_context's board. The agent runner reads neither: it takes its candidates from Linear and asks the brain about one ticket at a time. The maintainer's calls of 2026-12-12: a live claim on a neighbour makes a ticket ineligible for the runner and a lapsed one goes into its brief; the runner reads the neighbours from a new brain REST route; the route is a tool of the manifest, so sessions can call it too. PR 2 is the runner's rule and brief.

**What changed in PR 1.**
- **`claimed_neighbours`** (`server-portable/core/neighbours.ts`), read scope, over REST at `GET /v1/claims/neighbours` and as an MCP tool. It takes `ticket`, read as `claim_work` reads one (`claimTicketKey`, migration 115's `ob1_work_claim_issue` rule: control characters, the soft hyphen, zero-width space, word joiner and byte-order mark, and white space read away; matched as ASCII, then upper-cased); a value that is no ticket key is refused `REFUSED_CLAIM_INPUT` (400), never answered with none. It answers `{ ticket, neighbours, waitingRead, waitingUnread? }`. `neighbours` is the agenda's note for that ticket: the same store read (`claimedNeighbours`, SMD-4517 PR 1), the same grouping and order. `waitingRead` and `waitingUnread` are said as `list_claims` says them.
- **Not best-effort, unlike the note.** The read runs under the agenda's 2-second ceiling (`NEIGHBOURS_CEILING_MS`), and past it the statement is cancelled and the call fails. Any other failed read is the call's failure too. A role without the claims group is refused `CLAIMS_UNREADABLE` (503), told by the read's own refusal on `work_claims`; another table's refusal stays a fault naming it.
- **`groupNeighbours`.** The note's grouping and order (`neighboursOf`) became a pure function both read through, so the tool and the agenda order neighbours by one rule: the nearest first, a lapsed claim's holder first among the equally near, a lapsed claim first among a neighbour's claims.
- **The words** (`render.ts` `renderClaimedNeighbours`). Every neighbour and every claim is said, the nearest first, in the agenda note's words, with no budget, since one ticket's read needs none. None is said as none. The paused-work hint comes with a lapsed claim, and the waiting-state line where a live claim is said. A ticket that is no ticket key, which the op refuses before any read, is still quoted on one line. The value is the JSON.
- **The surface.** `tools.ts` and the generated `tools.json` (57 tools), the schema and its description, `calls.ts`, the core's index, `rest/routes.ts`, the MCP server's render table, the README's work-claims section ("six tools"), and the REST client's generated files. The REST client's check and test-mcp's tool order learn the new tool.
- **No migration.**

**Why.** The runner picks with nobody watching, so a clash it walks into costs a whole unattended run, and SMD-4517's note never reaches it. One rule in one place: the runner asks the brain's read rather than walking Linear's relations itself.

**Held.**
- **`server-portable/test-server.ts` [37d]:**
  - the ticket read as `claim_work` reads one and asked once under the ceiling; a value that is no key refused, nothing asked (blank, words, a piece after it, a long s, a leading zero, a one-letter team, eleven digits, a key 201 characters long with its spaces); the marks and control characters read away; a read past the ceiling failing the call;
  - its neighbours alone, the nearest first, a released claim not listed, no claim id;
  - `waitingRead` false and `waitingUnread` where the state was not read; none an empty list;
  - `work_claims` not readable refused `CLAIMS_UNREADABLE`, another table's refusal thrown;
  - the words: each neighbour and claim, the hint, the waiting line beside a live claim alone, none as none, a ticket that is no key quoted, both refusals.
- **`server-portable/test-rest-sql.ts` [17d]**, on real Postgres:
  - `GET /v1/claims/neighbours` and the MCP tool give one value, which the MCP text renders: a lapsed blocker one link away first, the claimed ticket through the Done one after it, a released claim not listed, no token;
  - none an empty list; a read key reads it; a capture-only key is refused 403; no ticket is refused 400;
  - a ticket that is no key refused 400 over REST and said over MCP; and the server's reading of a key equal to `ob1_work_claim_issue`'s on that database, for each of 37 inputs, among them format marks, the line and paragraph separators, C1 controls, no-break, ideographic and Mongolian spaces, a full-width letter, a dotless i, an astral character and a combining mark.
- **The REST client's check** drives the route; **test-rest** drives it with the other tools.
- **Mutants:** twelve, each failing test-server: the claims refusal dropped (the read's error then stops the suite); any table's refusal taken for the claims group's; every ticket's neighbours answered; `waitingRead` inverted; the paused-work hint dropped; the waiting line beside any claim; and since review pass 1, a non-key answered, the marks kept, no ceiling, upper-cased before the match, and no length cap (the first set's "ticket taken as given" became the first of these); since review pass 3, the control characters kept.
- **Suites** (with main `ea7c6bb33` merged in): test-server (1954), test-rest-sql (663), test-rest (855), test-auth (238), test-preflight (292), test-mcp (436), the REST client's test (232), the typecheck and the consistency checker pass.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | A ticket that was no key, after a trim and upper-case alone, answered "no claimed neighbours", where the runner reads none as free to start; and the reading was not `claim_work`'s, as the words said (`SMD-9` with a zero-width space read as no key, `ſmd-9` as SMD-9) | cold-read, walkthrough | 115's rule in `claimTicketKey`, held equal to `ob1_work_claim_issue` on real Postgres; anything else refused `REFUSED_CLAIM_INPUT` |
| 1 | The read ran with no deadline, where the agenda caps the same whole-board read at 2 seconds (SMD-5120) | cold-read, walkthrough | The agenda's ceiling; past it the call fails |
| 1 | The op's docblock sat on its result type; the file's header said every read here is best-effort; preflight's list of claim tools left it out; the empty answer was worded as a fact of the board, not of the brain's synced links | cold-read, walkthrough | Each moved or worded |
| 2 | The parity row's 18 inputs held none of the Unicode classes where Postgres's `[[:cntrl:]]` and `[[:space:]]` could part from the server's own classes | cold-read | 19 more inputs of those classes; none parts |
| 3 | Preflight said claimed_neighbours fails naming the table without SELECT on work_claims, where it is refused CLAIMS_UNREADABLE, and left it out of the calls a missing 115 function breaks; `claimTicketKey`'s doc and [37d] said list_claims reads a ticket by 115's key rule (it reads its filter by `ob1_work_claim_text` alone); the README read as if the one-link case were relates or blocks alone | cold-read, walkthrough | Each worded; preflight's pinned line follows |
| 3 | No test-server row read away a control character, so the step's removal survived every input there | walkthrough | A C0 and a C1 control in [37d]; that mutant now fails |

**Tidied while the files were open.** After three passes, one reader: 18 items in comments, two section headers, three labels, this record and the README bullet (the first shapes of the ticket's reading, a "best-effort" said twice, a call of SMD-4517's read as this ticket's, labels that said less than they assert). The sources transpile the same; the tests differ only in those labels.

**Not taken.**
- Several tickets in one call, which the store's read already takes: PR 2's design, with the runner's candidate count.
- Telling a ticket the brain holds no links for from one with no claimed neighbour: the agenda's note has the same limit, and board-sync brings a ticket in within minutes. It is the one way the runner's rule could fail open (a ticket not yet synced, a link made since the last pass, a brain with no board-sync), so PR 2 needs a rule for it.
- A coded, retryable refusal for a read past the ceiling: it answers a fault (500), as any failed read does; PR 2 decides what the runner does with a check that could not run.
- A NUL in a ticket: the server reads it away as a control character, where Postgres text cannot hold one and claim_work fails; it can only turn a failure into the same key's answer, never another key's.
- A role without the claims group still reaches Postgres and its ERROR line on each call, where the agenda checks `claimsRead` first: the refusal names the cause, and the call is rare.
- Naming the tool in `docs/work-claims.md`'s step 1: that is a change to the claim rules' text, which their own check holds to CLAUDE.md's.

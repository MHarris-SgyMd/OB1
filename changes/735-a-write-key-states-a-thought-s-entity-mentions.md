# 735. A write key states a thought's entity mentions through the REST core and MCP: PR 2 (SMD-3339)

PR 2 of SMD-3339. SMD-3339's record of PR 1 has migration 162: the role column, `record_thought_mentions` and the `mentions` action on the thought's log. This PR adds the operation over it, with no migration.

**What changed.**
- **The operation.** `record_thought_mentions(id, source, mentions)`, write scope: `POST /v1/thoughts/{id}/mentions` over REST and a tool of the same name over MCP. It is wired as every core write is: the tool list (`tools.ts`, `tools.json` regenerated), its spec, the dispatch table (so a plugin reaches it through `ctx.call`), the route, the store's call, the reply's words, and the MCP server's words and fault hint. The REST client is regenerated. Its MCP annotation is destructive. A withdrawal removes the source's rows, and it can prune an entity no thought mentions any longer, with its aliases and merge history. No event records that prune.
- **The thought** is named by its id, or by the `client_key` it was captured with, as `append_thought_evidence` names it (SMD-3314). A name that is no uuid is `NOT_FOUND`.
- **The input holds 162's rules.** Each refusal is `REFUSED_INPUT` (400), before the brain is asked.
  - The source is one lower-case word of at most 63 characters, and the set holds at most 200 mentions.
  - A name is 1 to 200 characters once its spaces are trimmed, counted as Postgres counts them (characters, spaces alone trimmed, as `btrim` does).
  - The type and role are 162's lists, a confidence is a number from 0 to 1, and no other key is taken: no aliases.
  - A name is refused if it holds a control character that the extraction worker's `cleanName` strips from a model's names: below U+0020 but tab, line feed and carriage return, which it keeps, and DEL (review passes 7 and 8). So a caller may echo any name the worker wrote.
  - The schema is stricter than 162 in three places: a type or role in capitals or with spaces around it, which 162 trims and lowercases; a name padded with spaces past 800 UTF-16 units in all; and a name holding one of those control characters.
  - The rules are in a leaf module, `server-portable/mentions.ts`, so the schema and the reply read them without loading the extractor's model calls.
- **The one rule the schema cannot hold** is 016's `normalize_entity_name`. It folds `-`, `_`, `/`, `\` and `#` to spaces and trims white space (spaces, tabs and line breaks) and the punctuation around a name (quotes, the backtick, `.`, `,`, `;`, `:`, `!`, `?` and brackets). So a name such as `--` or `...` normalises to nothing, while `@` or `&` does not, and is recorded. 162 refuses such a name as `BAD_MENTIONS`, with the mention's place, and the core says it as `REFUSED_MENTION` (400, `index`, `problem` `name_normalises_to_nothing`). 162's `BAD_SOURCE`, and any other `BAD_MENTIONS`, means the schema and the database have diverged: a fault, not the caller's.
- **One at a time per server.** The store holds a gate (`MentionsGate`). One statement goes to the database; the next waits in the process, holding no connection, for a second at most, then answers BUSY. 162's brain-wide lock serialises statements anyway, but each waiter there held a pool connection: ten callers at once slowed other keys' reads to one or two seconds (review pass 7, measured). The other takers of that lock (forget, delete, an acceptance) are not gated: SMD-5201 measures them.
- **`BUSY`**, a lock wait past 162's second, is `THOUGHT_MENTIONS_BUSY` (503, retryable): nothing was written, and the same call can land a moment later. So is a deadlock (40P01) that ends the statement. 162's block catches `lock_not_available` alone. Where Postgres picks the statement as a deadlock's victim (a merge or an extraction writing the same entities, SMD-5148), the store maps it, since the statement is its own transaction and wrote nothing. `NOT_FOUND` is 404.
- **The reply** counts what moved and what stands, and names the event: `added`, `removed`, `changed`, `mentions`, `heldElsewhere`, `tookOver`, `newEntities`, the gate's `refused` and `retyped`, `prunedEntities`, `requeued`, `event` (null when nothing moved) and `caller`. Its words say the standing count always, and each other count only where it holds one. A call that moved nothing is said as such, a repeat and a first statement alike. The MCP value carries the event as `eventId` and the source, held to 162's rule (up to 63 characters, past a token's 40). The key is in the text only.
- **The grants.** 162 runs as the server's database role, which needs the capture and extraction groups. Without the extraction group's three entity tables, every call faults. Without its `SELECT` on `priority_assertions`, a call that prunes an entity deletes one an open priority statement rests on, and the statement is left open. A withdrawal's re-queue acts only while entity extraction is on (`entity_extraction_key` set). Then 016's enqueue trigger already makes the claims' `SELECT`, `INSERT` and `UPDATE` part of the capture path, and preflight's `write privileges` row fails without them. One case is a trap: 162's guard asks for the claims' `UPDATE` and `ob1_config`'s `SELECT`, but not `SELECT` on the claims. A role granted the `UPDATE` by hand without it faults every withdrawal, whatever the key, and SMD-5196 mends the guard. The fault hint and the server README say so; the tool's description says only that the re-queue acts while entity extraction is on.
- **Preflight's `thought mentions` row.** It names what only it can:
  - the entity graph's writes, without which every call faults;
  - `SELECT` on `priority_assertions`, without which a prune deletes a stated entity;
  - the claims' `UPDATE` without `SELECT` on the columns the re-queue reads, where every withdrawal faults. This is read per column, as Postgres checks it.
  The capture path's grants are the `write privileges` row's. Before 162 the row skips. Where the ledger records 162 but the function is missing, it fails. db/README.md's grants table names the server's role in the extraction group's row.
- **Docs.** `server-portable/README.md` gains "A thought's entity mentions"; `db/README.md` and the event-log decision name the operation where they had said it was to come.

**Why.** SMD-3339's first item is a write-scoped REST-core operation that records a thought's mentions, so that `recipes/atomizer`'s entity resolver and `recipes/authorship-edges` can become REST clients (SMD-2140, SMD-2141). Its third is the MCP projection and the regenerated client. PR 1 decided the shape at the maintainer's word of 2026-12-11: an author is a role, a caller's key is `source:api:<source>`, and the caller goes on the thought's log.

**Held.**
- test-rest-sql [35]: both doors on a real brain. The ticket's Verify is held there:
  - the rows match the extraction worker's for the same names and types: the same entities, names, types and confidences, a ticket id the gate retypes and a year it refuses alike. The comparison is with `record_thought_entities` under an `extract:` key, the worker's write. The worker's TypeScript front end also does two things a caller's statement does not. It drops a mention below confidence 0.5 (a caller's statement records the confidence given). It trims white space at a name's ends (162 trims spaces alone). So an entity a caller creates may keep a tab at its name's edge as its display name, and resolves all the same;
  - a second identical call writes none: no row touched, by its xmin, and no second event;
  - a read key is refused 403.
- Also in [35]:
  - a role is recorded on the same entity, and fewer withdraws the rest;
  - `[]` clears them, and each event is the caller's;
  - a source naming an extracted entity takes its row over, and a second source naming it is held elsewhere;
  - a capture key is refused 403;
  - sixteen inputs are refused 400, and the bounds are taken;
  - a name that normalises to nothing is refused 400 with its place;
  - a held row gives `THOUGHT_MENTIONS_BUSY` through both doors, with nothing written;
  - a thought is named by its client_key;
  - the operation's schema against 162 itself, 65 cases (15 sources, 50 mentions) and the bound of 200: 162 takes every source and mention the schema admits, except a name that normalises to nothing. The three stricter cases are named (a type or role in capitals or padded, a name padded past 800 UTF-16 units, a control character the worker strips);
  - a brain before 162 gives a fault that names it.
- test-rest-sql [5] adds two refusals through both doors, forwarded too.
- test-server [23m]: the reply's words and values, the refusals, the hints, and the core against a store answering what 162 would (the thought and a client_key given in upper case passed lower-case, the caller, each count to its own field, each refusal, each divergence a fault). 162's envelope is read strictly.
- test-schema [147]: mentions.ts's types are entities.ts's and its roles the column CHECK's (its bounds are held to 162 in test-rest-sql [35]). The schema itself is held in test-rest-sql, not here: a db/ file may reach no package through server-portable/ (test-server's import guard), and the schema is zod.
- test-server [23m] also holds a deadlock on the statement (40P01) as BUSY, retryable at the door, and any other error a fault, against a stubbed connection. The review reader's reproduction (a second transaction closing a cycle on the thought's entities, `deadlock_timeout` 200 ms) answered 500 FAILED in rounds 0, 2 and 4 before and 503 BUSY after.
- test-preflight: the `thought mentions` row for
  - a role missing the entity graph's writes, and the graph granted (ok);
  - the claims' `UPDATE` without `SELECT` on the columns the re-queue reads (every withdrawal faults), and the columns' `SELECT` alone (ok);
  - no `SELECT` on `priority_assertions` (a prune deletes a stated entity);
  - the function gone with no ledger (a skip), and with the ledger recording 162 (a failure).
- test-mcp's tool order, test-client's sample and test-auth's mutating list.
- Mutants: every one of the branch, 24, re-run on the final tree after the boyscout tidy. Each suite passed unmutated first, and each mutant was caught by the row written for it, not by a crash or another row.
  - The 14 caught by test-server: the id's case, BUSY's retryability, the divergence check, client_key, a count that is no count, the source's guard, two sentences, the actor, three transposed pairs of counts, the deadlock's mapping, and the one-at-a-time gate left open.
  - The 7 caught by test-rest-sql: the strict object, the length count, the trim, BUSY's status, the 200 cap, 162's gate dropped for `source:api:` keys, and the control-character rule dropped.
  - The 3 caught by test-preflight: the row's claims fault, its per-column read, and its priority read.

**Tidied while the files were open.** After eleven review passes, three readers read the change by slice: sources, the suites' sections, and the prose. They made 38 behaviour-neutral items:
- 15 comments in the sources and suites, made true or plain. Some had kept an earlier pass's design (the pool's size, NUL's own refusal, what the re-queue moves), one was wrapped, and one comment said what a test sends in reverse;
- 23 prose items in this record, the server README and the event-log decision: long sentences split, run-on bullets made sub-bullets, and lines wrapped.
The TypeScript transpiles to the same code before and after, comments dropped. Each prose file keeps its counts of code spans, numbers, ticket ids, dates and quoted spans, and its table rows whole.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | A withdrawal's re-queue needs the worker group, and the hint and README named only capture and extraction: on such a role an extraction's mention, taken over and withdrawn, stayed gone | run-it | the worker group named; the description's re-queue conditional; an Upgrading note (585141ac9) |
| 1 | A call that moved nothing was said as a statement held before, false for a first statement the gate or another source took whole | cold-read | said as a call that moved nothing; plurals (585141ac9) |
| 1 | The annotation said not destructive, though a withdrawal can prune an entity and its aliases, which no event records | cold-read | destructiveHint true (585141ac9) |
| 1 | The core's lower-casing had no teeth: [23m]'s ids were all digits, and the first mutant run's catch was the import guard's row | mutant | hex ids and a client_key, in upper case (585141ac9) |
| 1 | Six of the reply's counts could be transposed unseen, every call answering 0 for them | mutant | distinct counts through the normaliser; a real takeover and held-elsewhere in [35] (585141ac9) |
| 1 | The Verify's match with the extraction held only for names the gate leaves alone | mutant | a retyped and a refused name in [35]'s statement (585141ac9) |
| 2 | A statement Postgres picked as a deadlock's victim answered 500 FAILED: 162 catches a lock timeout alone | run-it | 40P01 mapped to BUSY in the store (01489c82c) |
| 2 | Preflight had no row for the operation: a role granted capture and server passed and every call faulted, and one without the worker group re-queued nothing | run-it | the `thought mentions` row; the grants table names the server's role (01489c82c) |
| 2 | A statement and the extraction's own write deadlock with no merge, each stopping an extraction run | run-it | on SMD-5148, the lock order's ticket (01489c82c) |
| 3 | The re-queue needs SELECT on the claims beside the UPDATE, which 162's guard does not ask: preflight called a role ok whose every withdrawal faulted | run-it | the row reads the SELECT and says which follows; 162's guard is SMD-5196 (9ca23cb95) |
| 3 | The busy words said a lock was held past a second, where a deadlock answers busy under any timeout | cold-read | words that fit both (9ca23cb95) |
| 3 | The docs said neither that a statement marks its thought written (142's staleness) nor where a set stops (200 a source, two calls not adding up) | walkthrough | README and description (9ca23cb95) |
| 4 | The row's re-queue warning was noise with the extraction key unset and a duplicate of `write privileges` with it set, and its worker-group remedy changed nothing | run-it | the arm dropped; the capture and extraction groups alone named (532b3a006) |
| 4 | The row read the claims' SELECT by table, warning of a fault where SELECT on the three columns the re-queue reads let every withdrawal succeed | run-it | read per column (532b3a006) |
| 4 | The row called a role ok that could not read `priority_assertions`, whose prune deleted an entity an open statement rests on | run-it | a warning, the extraction group's remedy (532b3a006) |
| 5 | The busy words left out the brain-wide supersession lock, telling a caller refused for another thought's forget that its own thought was held | cold-read | the lock named (2f1148fbf) |
| 5 | test-preflight's cases restored grants by assuming the fixture's state, one granted outside the try that undoes it | cold-read | each grant read first and put back as found (2f1148fbf) |
| 6 | The description pointed a model at thought_changes to see what it recorded, which shows no names, and nothing else reads mentions back: a model that checked found nothing and retried under new sources | walkthrough | the description says what reads them and what does not; the names are SMD-5197 (471499a6b) |
| 6 | Nothing said a call adds and withdraws only under its own source, or how to choose one: "remove Bob" left the extraction's Bob, and a new word each session piled sets up | walkthrough | the description and the source field say both (471499a6b) |
| 6 | From this release callers write mentions events, which an older server fails thought_changes on, and this fragment's Upgrading note said nothing of a rollback | run-it | the rollback rule in the note (471499a6b) |
| 7 | Statements waiting on 162's brain-wide lock each held a pool connection: ten callers slowed other keys' reads to one or two seconds | run-it | one statement at a time per server, waiters off the pool (7ec5a40ca) |
| 7 | A name took the control characters the extraction worker strips from a model's names | run-it | refused by the schema (7ec5a40ca) |
| 7 | A withdrawal pruned an operator-merged entity with its aliases and merge record, by 162's prune rule | run-it | SMD-5198 (7ec5a40ca) |
| 8 | Pass 7's name rule refused tab, line feed and carriage return, which the extraction worker keeps, so a caller echoing an extracted name lost its whole call | cold-read | the rule refuses the worker's own set (fd7358477) |
| 10 | Nine passes left dead exports (one a second definition of 162's key), a test-schema clause comparing constants with their own copies, and type comments missing the gate's BUSY | cold-read | deleted, cut, and named (1020d4a11) |
| 11 | The gate kept this operation off the pool, but the supersession lock's other takers may hold it the same way, which nothing recorded | cold-read | SMD-5201 (ffeabdb09) |
| tidy | The tidy readers' notes: [35] never checked the key on the rows written over MCP, and the record claimed a mutant run on the final tree that later passes had outdated | cold-read, run-it | the key checked on both doors; all 24 mutants re-run on the final tree (08e09f42b) |

**Not taken.**
- Splitting the gate and the preflight row's SMD-5196 arm into tickets of their own (review pass 11). Each is small, tested and measured. The gate keeps this operation from starving the pool, and SMD-5201 asks the same of the lock's other takers. The arm names a trap that 162's guard sets until SMD-5196 lands, and that ticket's comment lists what to unwind.
- A problem code for `REFUSED_MENTION`. 162's `BAD_MENTIONS` carries none, so the core picks the normal-form refusal by the end of 162's message. [35] holds it against 162 itself, and a reworded message would turn a 400 into a fault, which the test would show.
- Calling the function as the narrowly granted role inside test-preflight's cases (review pass 5). That suite's role lacks the capture path's writes, so a call would fail for another reason. A probe confirmed the row's verdicts: it ran the function under a role in each state. SMD-5196's test will hold the guard itself. The row's unread-ledger and could-not-verify arms copy the validity row's, which its own cases hold.
- A worker-group requirement for the re-queue. Review passes 1 to 3 named the worker group for it. Pass 4's grant matrix (18 roles, each call through the REST core) showed the re-queue acts only while `entity_extraction_key` is set, when the capture path already holds the claims' grants. So the operation needs no group beyond capture and extraction, and preflight warns only where this row alone can tell.
- A re-queue of a claim still `claimed`. 162 re-queues the recorded key's `succeeded` claim alone, as its comment says: a claimed row is a worker's live lease. A statement that takes over and withdraws an entity between an extraction's write and its worker marking the claim succeeded leaves that extraction's mention gone. Not measured; 162's rule, unchanged here.
- Binding a source word to the calling key. Another write key can overwrite, withdraw or squat a source's statement (review pass 7), as it can edit or delete any thought: the trust model gives write keys the corpus. Showing who holds a source is on SMD-5197.
- A bound on how long the gate's holder may hold it (review pass 8). A statement waiting for a pool connection, or on a hung one, holds the gate, so the process's other statements answer BUSY meanwhile. But such a stall stalls every write path the same way; the stack's database is on its own network; and 162 bounds every lock wait. Not taken for this rare case.
- A uuid-only schema for `id`. A name that is no uuid answers `NOT_FOUND`, as `update_thought`'s and `delete_thought`'s do (review pass 6); a client_key is itself a uuid.
- Aliases. 162 takes none from a caller (PR 1's review pass 5), so neither does the operation; the ticket's "016's shape (name, type, confidence, aliases)" stands without them.

**Follow-ups.**
- The supersession lock's other takers waiting on the pool, unmeasured: SMD-5201 (review pass 11).
- A withdrawal prunes an entity an operator merged, with its aliases and merge record, by `record_thought_entities`' rule, which spares less than `forget_thought`'s: SMD-5198 (review pass 7).
- The reply counts but names nothing it moved, left standing, or found refused, retyped or held elsewhere, and nothing reads the mentions back, so a model calling the tool cannot see what it recorded: SMD-5197 (review pass 6), beside SMD-2993's entity reads.
- 162's re-queue guard asks for `UPDATE` on `thought_work_claims` but not `SELECT`, so a role holding the one faults every withdrawal: SMD-5196 (review pass 3).
- The ports of the vendored writers onto the operation: SMD-2140 and SMD-2141.
- The entity reads: SMD-2993.
- The entity lock order: SMD-5148, for a statement and a merge. Since review pass 2's comment there, it covers a statement and the extraction's own write too, which deadlock with no merge. Measured on one thought in a loop, 21 of the extraction's writes ended 40P01 in 40 s, each stopping its worker's run. It predates 162, and a `source:` structured pass in SQL meets it the same way.

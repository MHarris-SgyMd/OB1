---
type: added
bump: minor
tickets: [SMD-5000]
---

## Changelog

Three operations over REST and MCP approve a ticket for the agent runner, withdraw an approval, and read them: `approve_ticket` (`POST /v1/approvals/{ticket}`), `withdraw_ticket_approval` (`DELETE /v1/approvals/{ticket}`) and `ticket_approvals` (`GET /v1/approvals`, one ticket's or a page of every ticket's open ones). An operator key, or a key the operator named a decider, approves the ticket's text as board-sync copied it; a pinned hash the copy does not match is refused, naming the title or the description. Seven refusal codes say why a call was refused, and preflight's `approvals` row checks the functions and grants. The REST client is regenerated (SMD-5000 PR 1b).

## Record

Ticket approvals over REST and MCP: approve_ticket, withdraw_ticket_approval and ticket_approvals (SMD-5000)

PR 1b of SMD-5000. PR 1a (OB1 PR 1147, migration 174) added the record; this gives the server its operations. PR 2 has the runner take a ticket only with a live approval whose hashes match the ticket's text in Linear. No migration.

**The operations.**
- **`approve_ticket`, `POST /v1/approvals/{ticket}`, write.** The ticket, an optional `policy` (100 characters) and `reasons` (1000), and optional pins `title_sha256` and `description_sha256` (64 hexadecimal digits, any case, trimmed and lower-cased before they are sent). It answers `{outcome: approved | unchanged, approval, replaced, copy}`. Its description says a pin is a hash the caller computed, never one the brain gave; that the brain's copy lags Linear by up to a board-sync pass, told by the copy's `linearUpdatedAt`; and that the call is not idempotent (`idempotentHint` false): made again without pins after board-sync copies an edit, it approves the new text.
- **`withdraw_ticket_approval`, `DELETE /v1/approvals/{ticket}`, write.** `{outcome: withdrawn | nothing_to_withdraw, withdrawn}`.
- **`ticket_approvals`, `GET /v1/approvals`, read.** With `ticket`: `{ticket, copy, approvals, historyTruncated, closedMore}`, the copy being its hashes and copy time or `{problem, problemCode}`. Without: `{ticket: null, approvals, truncated, nextBeforeSeq}`, read on with `before_seq`. A cursor given with a ticket is refused before the store.

**What the server asks first.** A key without write scope is refused before the store (a read key `FORBIDDEN` by the manifest, one reaching the core through a caller of its own `WRITE_SCOPE_REQUIRED`), and so is a key whose agent id the registry cannot give (`APPROVAL_UNATTRIBUTED`, retryable while the registry is away), as the other writers that name an agent ask. The envelope sent states the write scope (`itemEnvelope(actor, "write")`): the actor's own envelope states a scope for a capture key alone, and 174 refuses any but write (review pass 5 of PR 1a named this).

**The refusals.** 174's codes become the server's: `NOT_A_DECIDER` as `REFUSED_NOT_A_DECIDER` 403 with the key's kind and agent id, `NO_ACTIVE_KEY` as `REFUSED_NO_ACTIVE_KEY` 403, `NO_BOARD_COPY` as `APPROVAL_NO_BOARD_COPY` 422 with its `problem` (never retryable: `no_copy` is also a ticket on a board board-sync does not read), `TEXT_DIFFERS` as `APPROVAL_TEXT_DIFFERS` 409 with which differ and the copy, `APPROVAL_UNATTRIBUTED` with the cause `registry_unknown`. A `READ_ONLY_KEY` is a fault: every key the core sends has write scope, so it means the envelope lost it. A malformed argument (174's SQLSTATE 22023) is `REFUSED_APPROVAL_INPUT` 400, naming the argument by the database's words (`ticket`, `policy`, `reasons`, `pin`, `cursor`); 174's raises about the server's own envelope stay the store's fault. An answer whose shape is not 174's is a fault, never printed. A NUL in the ticket, `policy` or `reasons` is `REFUSED_INPUT` 400 naming the field, refused by the operation's schema as capture's is (review pass 4).

**The values.** `server-portable/approvals.ts` reads 174's jsonb into camel case (`title_sha256` as `titleSha256`, `issue` as `ticket`, `not_live` as `notLive`), as `deliverables.ts` reads 134's. The MCP text names each approval by its ticket, decider and time, quotes its reasons and the Linear time its copy held on one line, says live or why not, and says what each refusal asks of the caller.

**Preflight.** An `approvals` row: a skip before 174; a failure naming any of 174's three functions missing under its signature; a warning naming each of the claims group's grants on `ticket_approvals` and `approval_deciders` the server's role lacks, with the `--grant --groups claims` fix; ok otherwise.

**Tests.** test-rest-sql [43], both doors on Postgres: an operator approves, a pin that differs, no copy, a malformed key, an agent no decider, a read key; one ticket's read alike over both doors; the listing; a declared agent approving and withdrawing its own, the operator withdrawing every open one; a NUL in each text argument over both doors. test-server [45]: the readers, and the core with a stub store through every refusal, including the ones a real brain reaches only by breaking the suite's keys. test-preflight: the row ok on a whole brain and a warning for a role lacking the writes. test-mcp's tool order and test-client's inputs.

**For PR 2** (a consumer walkthrough, review pass 2):
- The runner's board query reads each ticket's `description` and hashes `title` and `description ?? ""` as UTF-8, untrimmed; `matchesCopy` is not the check, the copy can be stale.
- It parses the replies itself, as `readClaims` does: the listing is the answer with `ticket` null; `approvals: []` is no approval, `copy.problemCode` a copy problem; a brain before this PR answers 404 `NO_ROUTE` or 405, read as `readNeighbours` reads it.
- The listing only grows (an approval on a finished ticket stays open), so each tick follows `truncated` and `nextBeforeSeq` to the end; a replace between pages can drop a ticket for a tick, so the `agent-ready` mirror is removed only after that ticket's own read.
- It counts `live` approvals alone, says whether a declared decider counts or only an operator, and refuses an approval whose `decider.agentId` is its own key's (`GET /v1/whoami`): a key declared by mistake must not approve its own work.

**Follow-ups.** SMD-5563: a NUL in `claim_work`'s or `list_claims`' ticket is the same 500 this PR's pass 4 closed for its own operations, and 88 of 118 string arguments carry no NUL refinement; audit them. SMD-5564: MCP tools accept arguments their schema does not name, where REST refuses them, so a misspelt pin or filter is dropped silently.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | 174's `READ_ONLY_KEY` was said to the caller as `WRITE_SCOPE_REQUIRED`, though the core sends a write key alone: a write key would be told it has no write scope for an envelope the store built without one. | cold-read | A fault naming the lost scope, for approve and withdraw; rows for both. |
| 1 | A refusal named the ticket by a JavaScript trim and upper-case, not as 174 cleans a key (control characters, zero-width marks), and the words printed it unflattened. | cold-read | Cleaned as 174's `ob1_work_claim_text` cleans it, printed on one line; a row with a control character and a zero-width space. |
| 1 | Preflight said both writers fail for a role missing INSERT alone, though a withdrawal only closes. | cold-read | The words follow what is missing: SELECT every tool, UPDATE both writers, INSERT `approve_ticket` alone; a row for INSERT alone. |
| 1 | The README promised the database's words in a `message` field REST never sends; OpenAPI's 503 text left `APPROVAL_UNATTRIBUTED` out of the codes with Retry-After for `registry_away` alone. | cold-read | The README says the MCP text carries them; the 503 text names it. The client regenerated. |
| 1 | No row read a withdrawal's store refusals, a real not-live approval or one whose copy changed, and the read-key rows checked the status alone. | cold-read | Rows for each, and the read key's code. |
| 2 | `approve_ticket`'s description asked a chat model to pin hashes it cannot compute, and offered the brain's own (a refusal's copy, the read's): a pin copied from those always passes, an approval of text nobody checked. | walkthrough | The description says a pin is a hash the caller computed, never the brain's, and how to check without one. |
| 2 | A model that edits a ticket and then approves records board-sync's older copy, told "Approved": nothing said the copy lags Linear, and no reply showed the Linear time the copy holds. | walkthrough | The description says the copy lags a pass and how to tell; each approval's line shows the copy's `linearUpdatedAt`, and the approve reply says to approve again if Linear's is later. |
| 2 | `no_copy` was retryable, though it is also a ticket on a board board-sync never reads; `approve_ticket` was hinted idempotent, though an unpinned retry after an edit approves new text. | walkthrough | `APPROVAL_NO_BOARD_COPY` is never retryable, its words naming both causes; `idempotentHint` false, said in the description. |
| 3 | After the merge of main renumbered this PR's sections, the record still named test-rest-sql [42] and test-server [43], and two section headers still said `no_copy` retryable and `READ_ONLY_KEY` as `WRITE_SCOPE_REQUIRED`, behaviours passes 1 and 2 had changed. | cold-read | The record names [43] and [45]; the headers say what their rows test. |
| 3 | `approve_ticket`'s description sent a model to `ticket_approvals` for the copy's `linearUpdatedAt`, which its text did not show; the approve reply said "later than the one above" when the copy held no Linear time. | cold-read | The read's text shows the copy's Linear time; the reply says what to do when there is none; a row reads it. |
| 3 | The docs said a key without write scope gets `WRITE_SCOPE_REQUIRED`, though the manifest refuses a read key `FORBIDDEN` first; the unchanged rule left out the decider's name, kind and declaration; `ticket_approvals` named none of its refusals, and the README no `other` problem. | cold-read | Each said as the code does. |
| 4 | A NUL in the ticket (path or query), the policy or the reasons was a 500 carrying Postgres's own words, over REST and MCP: Postgres rejects the byte before 174's cleaning runs. `claim_work` and `list_claims` answer the same today. | run-it | The three operations refuse a NUL as capture does (`REFUSED_INPUT`, 400, naming the field); a row for each argument over both doors. The claim calls are left as they are. |
| 4 | The Linear time in the MCP text was flattened but not quoted. | run-it | Quoted, as the reasons are. |


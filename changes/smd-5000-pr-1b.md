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
- **`approve_ticket`, `POST /v1/approvals/{ticket}`, write.** The ticket, an optional `policy` (100 characters) and `reasons` (1000), and optional pins `title_sha256` and `description_sha256` (64 hexadecimal digits, any case, trimmed and lower-cased before they are sent). It answers `{outcome: approved | unchanged, approval, replaced, copy}`.
- **`withdraw_ticket_approval`, `DELETE /v1/approvals/{ticket}`, write.** `{outcome: withdrawn | nothing_to_withdraw, withdrawn}`.
- **`ticket_approvals`, `GET /v1/approvals`, read.** With `ticket`: `{ticket, copy, approvals, historyTruncated, closedMore}`, the copy being its hashes and copy time or `{problem, problemCode}`. Without: `{ticket: null, approvals, truncated, nextBeforeSeq}`, read on with `before_seq`. A cursor given with a ticket is refused before the store.

**What the server asks first.** A key without write scope is refused `WRITE_SCOPE_REQUIRED` before the store, and so is a key whose agent id the registry cannot give (`APPROVAL_UNATTRIBUTED`, retryable while the registry is away), as the other writers that name an agent ask. The envelope sent states the write scope (`itemEnvelope(actor, "write")`): the actor's own envelope states a scope for a capture key alone, and 174 refuses any but write (review pass 5 of PR 1a named this).

**The refusals.** 174's codes become the server's: `NOT_A_DECIDER` as `REFUSED_NOT_A_DECIDER` 403 with the key's kind and agent id, `NO_ACTIVE_KEY` as `REFUSED_NO_ACTIVE_KEY` 403, `NO_BOARD_COPY` as `APPROVAL_NO_BOARD_COPY` 422 with its `problem` (retryable for `no_copy` alone), `TEXT_DIFFERS` as `APPROVAL_TEXT_DIFFERS` 409 with which differ and the copy, `APPROVAL_UNATTRIBUTED` with the cause `registry_unknown`. A `READ_ONLY_KEY` is a fault: every key the core sends has write scope, so it means the envelope lost it. A malformed argument (174's SQLSTATE 22023) is `REFUSED_APPROVAL_INPUT` 400, naming the argument by the database's words (`ticket`, `policy`, `reasons`, `pin`, `cursor`); 174's raises about the server's own envelope stay the store's fault. An answer whose shape is not 174's is a fault, never printed.

**The values.** `server-portable/approvals.ts` reads 174's jsonb into camel case (`title_sha256` as `titleSha256`, `issue` as `ticket`, `not_live` as `notLive`), as `deliverables.ts` reads 134's. The MCP text names each approval by its ticket, decider and time, quotes its reasons on one line, says live or why not, and says what each refusal asks of the caller.

**Preflight.** An `approvals` row: a skip before 174; a failure naming any of 174's three functions missing under its signature; a warning naming each of the claims group's grants on `ticket_approvals` and `approval_deciders` the server's role lacks, with the `--grant --groups claims` fix; ok otherwise.

**Tests.** test-rest-sql [42], both doors on Postgres: an operator approves, a pin that differs, no copy, a malformed key, an agent no decider, a read key; one ticket's read alike over both doors; the listing; a declared agent approving and withdrawing its own, the operator withdrawing every open one. test-server [43]: the readers, and the core with a stub store through every refusal, including the ones a real brain reaches only by breaking the suite's keys. test-preflight: the row ok on a whole brain and a warning for a role lacking the writes. test-mcp's tool order and test-client's inputs.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | 174's `READ_ONLY_KEY` was said to the caller as `WRITE_SCOPE_REQUIRED`, though the core sends a write key alone: a write key would be told it has no write scope for an envelope the store built without one. | cold-read | A fault naming the lost scope, for approve and withdraw; rows for both. |
| 1 | A refusal named the ticket by a JavaScript trim and upper-case, not as 174 cleans a key (control characters, zero-width marks), and the words printed it unflattened. | cold-read | Cleaned as 174's `ob1_work_claim_text` cleans it, printed on one line; a row with a control character and a zero-width space. |
| 1 | Preflight said both writers fail for a role missing INSERT alone, though a withdrawal only closes. | cold-read | The words follow what is missing: SELECT every tool, UPDATE both writers, INSERT `approve_ticket` alone; a row for INSERT alone. |
| 1 | The README promised the database's words in a `message` field REST never sends; OpenAPI's 503 text left `APPROVAL_UNATTRIBUTED` out of the codes with Retry-After for `registry_away` alone. | cold-read | The README says the MCP text carries them; the 503 text names it. The client regenerated. |
| 1 | No row read a withdrawal's store refusals, a real not-live approval or one whose copy changed, and the read-key rows checked the status alone. | cold-read | Rows for each, and the read key's code. |


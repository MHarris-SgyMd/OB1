---
type: added
bump: minor
tickets: [SMD-5658]
migrations: []
---

## Changelog

`ticket_approvals` (`GET /v1/approvals`) takes `include_text`: with `ticket`, the brain's copy carries the `title` and `description` its hashes are of, read in the same statement as the hashes and held to them (SMD-5658). It is served over REST alone; the MCP tool of the same name takes the argument and answers without the text, saying so. A client with no Linear key can now show the text it approves and pin the hashes it computes from what it showed. `include_text` without `ticket` is refused. No migration.

## Record

The copy's text on one ticket's approvals read — PR 2a of SMD-5658 (SMD-5658)

PR 1 (OB1 PR 1218) made the operator key and approvals from a terminal. The maintainer asked for a GUI page too. The GUI reads the brain alone and holds no Linear key, and the brain's approvals read gave the copy's hashes, never its text, so a page could show nothing the decider read. On 2026-12-23 the maintainer chose a core read of the text over a page bound to the copy's time alone. PR 2 split at that plan: this PR is the read; PR 2b is the page.

**What changed.**

- **`include_text`** (`core/schemas.ts`), a boolean, with `ticket` only. Without `ticket` it is refused before the store, `REFUSED_APPROVAL_INPUT` with problem `include_text` (`core/approvals.ts`, `core/refusal.ts`): the listing would carry every approved ticket's whole text.
- **The read** (`store-sql.ts`). One statement: `ticket_approvals(ticket)` in a `MATERIALIZED` CTE, and, where its copy is readable (the CASE settles it before any cast), `title` and `description` from board-sync's canonical of the issue in `thought_sources`, the row 174's `ob1_approval_copy` hashes. The server group has held SELECT on `thought_sources` since 059. One statement is one snapshot, and `ticket_approvals` is STABLE, so it reads the same row. No migration, and no new grant.
- **The reader** (`approvals.ts`). `ApprovalCopy` gains `title` and `description` (null where Linear holds none, which hashes as the empty string), present only when asked and a copy is readable. The text must hash to the copy's own hashes (UTF-8, as 174 hashes): a text another hash is of is a fault, never shown, since a page pinning from it would only be refused.
- **MCP carries no text** (`render.ts`). The title and description are served over REST alone, to a client that shows them to a person (the GUI). An MCP answer asked `include_text` carries neither, in its lines or its value, since its value is `structuredContent`, which Claude Code, VS Code and Codex hand the model alone, and an approvals read is no place for a ticket's whole text unmarked; its lines say REST serves them. The brain keeps a ticket's words from no model: an agent reads them in the ticket's board-sync thought, with the trust its writer has, or in Linear.
- **Docs.** `server-portable/README.md`'s route table and a paragraph on the copy's text.

**Bump.** Minor: a new argument and field on a shipped read, with no migration, tool or route. MAINTAINING.md lists neither case; SMD-3671's `unreviewed` mark on the reads took minor with no migration, and change 730's record left such a case the maintainer's to read, as this one is. Nothing that was answered changes: without `include_text` the answer is the same.

**Held.**

- `test-server.ts` [46]: `include_text` without a ticket refused before the store; the store asked for the text with it, and not otherwise; the reader's text beside the hashes, a null description as `""`, none when not asked or with no copy; a text another hash is of, a missing text and a description that is not text or null, each a fault.
- `test-rest-sql.ts` [43], on Postgres: a read key's, the text beside the hashes over REST; over MCP the same answer but for the text, which neither its value nor its lines carry, its lines saying REST serves it; not asked, none, and MCP's lines silent of it; a description null or absent from the copy read as null, hashed as `""`; a copy 174 reads as not JSON, and no copy, each answering its problem and no text (the cast never tried); without a ticket 400.
- `test-store-sql.ts` [26], on Postgres: under a role holding only the capture, server and claims groups, the copy's text read beside its hashes, a CR LF kept; a cursor with a ticket refused on the text read too. Its role is dropped first if an interrupted run left it, and dropped after only if it stands.
- Mutants, each run against the suite that should catch it: the reader's hash check dropped; the CASE guard dropped, so the cast runs on any copy; the refusal without a ticket dropped; the text read whether asked or not; and in pass 1, the MCP value keeping the text, and the text read's cursor dropped.

**Review passes.** Three. Pass 3 ran the read on a scratch stack built from this branch, through its proxy's `/api` and its MCP server: a copy holding a CR LF, a bidi override, guillemets and an emoji came back as stored, hashed to its own hashes, and an approval pinned from it was approved and read live and matching; MCP's reply held none of the text. It found nothing to fix.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The text reached the model raw over MCP: the answer's value is `structuredContent`, which some clients hand the model alone, so lines that left the text out protected nothing, and the docs said they did | cold-read | MCP's answer carries neither field, value or lines; its lines say REST serves the text; docs corrected |
| 1 | The text read passed no cursor, so a store caller's `beforeSeq` with a ticket was dropped, not refused as 174 refuses it | cold-read | the cursor goes as given; `test-store-sql.ts` [26] holds the refusal |
| 2 | `test-store-sql.ts` [26] opened its cleanup before the role was made and dropped it unconditionally, so a failure before `CREATE ROLE` hid the real error and left the connection open, and a role an interrupted run left failed the next run | cold-read | dropped first if it stands, made inside the `try`, the cleanup dropping only what stands and closing the connection whatever fails |
| 2 | `test-rest-sql.ts` [43] left two copies' thoughts behind, and skipped the third's delete when a row threw | cold-read | all three deleted after the row and again in the section's `finally` |

**Tidied while the files were open.** A tidy read after the three passes: 15 items in 9 files, none a behaviour change. Comments, a section header and a row's message made true since pass 1, a redundant cast and a misleading local, wraps, the file's own hash import, this record's `Held` heading and its mutants line. Every suite's rows were the same but for timings and made-up ids, and all six mutants were killed again.

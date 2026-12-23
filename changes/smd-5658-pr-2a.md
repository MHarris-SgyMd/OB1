---
type: added
bump: minor
tickets: [SMD-5658]
migrations: []
---

## Changelog

`ticket_approvals` (`GET /v1/approvals`, and the MCP tool of the same name) takes `include_text`: with `ticket`, the brain's copy carries the `title` and `description` its hashes are of, read in the same statement as the hashes and held to them (SMD-5658). A client with no Linear key can now show the text it approves and pin the hashes it computes from what it showed. `include_text` without `ticket` is refused. No migration.

## Record

The copy's text on one ticket's approvals read — PR 2a of SMD-5658 (SMD-5658)

PR 1 (OB1 PR 1218) made the operator key and approvals from a terminal. The maintainer asked for a GUI page too. The GUI reads the brain alone and holds no Linear key, and the brain's approvals read gave the copy's hashes, never its text, so a page could show nothing the decider read. On 2026-12-23 the maintainer chose a core read of the text over a page bound to the copy's time alone. PR 2 split at that plan: this PR is the read; PR 2b is the page.

**What changed.**

- **`include_text`** (`core/schemas.ts`), a boolean, with `ticket` only. Without `ticket` it is refused before the store, `REFUSED_APPROVAL_INPUT` with problem `include_text` (`core/approvals.ts`, `core/refusal.ts`): the listing would carry every approved ticket's whole text.
- **The read** (`store-sql.ts`). One statement: `ticket_approvals(ticket)` in a `MATERIALIZED` CTE, and, where its copy is readable (the CASE settles it before any cast), `title` and `description` from board-sync's canonical of the issue in `thought_sources`, the row 174's `ob1_approval_copy` hashes. The server group has held SELECT on `thought_sources` since 059. One statement is one snapshot, and `ticket_approvals` is STABLE, so it reads the same row. No migration, and no new grant.
- **The reader** (`approvals.ts`). `ApprovalCopy` gains `title` and `description` (null where Linear holds none, which hashes as the empty string), present only when asked and a copy is readable. The text must hash to the copy's own hashes (UTF-8, as 174 hashes): a text another hash is of is a fault, never shown, since a page pinning from it would only be refused.
- **The words** (`render.ts`). MCP's lines say the title and description are in the answer's value and never print them: they are the ticket's words as Linear holds them, written by whoever edits it.
- **Docs.** `server-portable/README.md`'s route table and a paragraph on the copy's text.

**Bump.** Minor: a new argument and field on a shipped read, the way SMD-3897's new read was minor with no migration. Nothing that was answered changes: without `include_text` the answer is the same.

**Checked.**

- `test-server.ts` [46]: `include_text` without a ticket refused before the store; the store asked for the text with it, and not otherwise; the reader's text beside the hashes, a null description as `""`, none when not asked or with no copy; a text another hash is of, a missing text and a description that is not text or null, each a fault.
- `test-rest-sql.ts` [43], on Postgres: through both doors, a read key's, the text beside the hashes, MCP's value the REST body, its lines naming where the text is and printing none of it; not asked, none; a description null or absent from the copy read as null, hashed as `""`; a copy 174 reads as not JSON, and no copy, each answering its problem and no text (the cast never tried); without a ticket 400.
- Mutants, each run against the suite that should catch it: the reader's hash check dropped; the CASE guard dropped, so the cast runs on any copy; the refusal without a ticket dropped; the text read whether asked or not.

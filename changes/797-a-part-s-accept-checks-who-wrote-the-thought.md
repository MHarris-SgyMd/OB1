# 797. A part's accept checks who wrote the thought that shows it — the proposals' WRITER rule, read for a part (SMD-4446)

PR 3b-5 of SMD-4446, on 3b-4. Review pass 1 of PR 3b-2 named that a part's accept reads no writer and no trust, where a proposal's does; the maintainer answered on 2026-12-15 that the check is wanted. PR 3b does not merge before SMD-4529 has landed.

**What changed.** No migration: the check is the store's, as the proposals' is.

- **The rule.** A proposal's accept makes one side stand over the other, and is refused without force where that side's text is a capture-only key's or of lower trust (SMD-2707). A part's accept makes nothing stand. It marks a statement of one thought settled on the word of the other thought, the one whose words show it. So that thought is the one an accept believes, and the one read.
- **Flagged** where the showing thought's text is still a capture-only key's alone (094's `ob1_capture_only_text`) and another captured the statement's thought; or where both thoughts have a trust recorded and the showing thought's ranks below the holder's (ingested below agent below operator). A thought with no trust recorded is not flagged for it, as a proposal's side is not. The holder's own standing flags nothing.
- **The guard** (`server-portable/part-review.ts`) runs on an accept, under the supersession lock and the part's row lock, taken in the order migration 171's function takes them. It reads the part, whether it is still the decision the caller read, and who wrote each thought.
- **A part no longer as read is answered first,** and so is one accepted already: the function's own refusals. No caller is told to force an accept that its stale read would then refuse.
- **`REFUSED_PART_WRITER`** (409) at REST and MCP, with `shownBy` (older or newer), `captureOnly`, `lowerTrust`, the part's `status` and `edited` (a text has moved too, which force would also waive). The CLI prints the same in a line of its own.
- **`force` waives it.** The reply of an accept forced over the writer says which thought and why, and `writerForced` in the value carries the flag.

**Why.** An accepted part marks a statement settled on every read of its thought. Without the check any write key could accept a part whose showing thought was outside text, or a capture-only key's, with no more than the listing's notice beside it.

**Held.**

- **test-server [41],** 4 rows, offline: the rule over 14 cases of trust, capturer and holder; the core's mapping and the value of a forced accept; the reply's sentence; the refusal's words.
- **test-rest-sql [3c],** 1 row, on PostgreSQL 16 through both doors: a statement the writer captured, shown settled by a capture-only key's thought, refused 409 with the same value over MCP; a stale read answered first; forced, with the flag in the reply and the row's `accepted_forced` false; a reject asks no writer; and a thought an importer's key captured, showing an operator's statement settled, flagged for its trust too.
- **test-live [16d],** 1 row: the CLI as a process, refused and then forced.
- **test-engines:** the two `--force` refusals say the part's second case.

**Mutants.** 21 of the cut's own code. 20 each fail a row: 10 of the rule, the core's mapping and the words on test-server; 8 of the guard on test-rest-sql [3c] cut out alone on Postgres (the refusal not made, force not waiving it, a stale read told to force, each of the three reads dropped, a reject checked too); 2 of the CLI's lines on test-live [16]. One changes nothing: the holder's trust tested as recorded is implied by the showing thought's ranking below it, a redundancy the proposals' rule has too.

**Not taken.**

- **The part's row does not record that force waived the writer.** `accepted_forced` is migration 171's and is true for a moved text alone. Recording it is a column and a migration; the reply and the CLI's line say it.
- **No WRITER line in the listing.** `list_supersession_proposals` flags a proposal before anyone tries to accept it. A part's block shows outside text under its notice and no more: a reviewer learns of the flag from the refusal. Not asked.
- **A capture-scope worker key at the CLI** decides as before, the maintainer's answer of the same day.

**Follow-ups.** None filed in this cut. SMD-5254 asks for a read that shows what an accept recorded; what a forced accept waived belongs with it.

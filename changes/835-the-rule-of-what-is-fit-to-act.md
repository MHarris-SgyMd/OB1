# 835. The rule of what is fit to act on, and the revalidation read: PR 1 (SMD-3900)

**What changed.**
- **The rule** (`server-portable/core/eligible.ts`), decided by the maintainer on 2026-12-18 over SMD-3887's validity read. A thought is eligible when:
  - its validity reads unchallenged or supported;
  - its freshness reads current, legacy or none;
  - no axis reads unknown.

  Each reason that holds is named, by axis and state. The review axis alone leaves nothing out, so a pending proposal leaves out the side it would supersede and not, by its review, the side that would stand. A lineage row stale only through another thought's edit is not counted: a proposal's and a relation's row name both texts, so an edit of one thought had read every thought paired with it stale until an operator asked for the pair to be judged again, the standing side of a proposal among them. A row counts where the thought's own text moved under it, or where what moved cannot be read, and `othersMoved` lists the other thoughts (decided 2026-12-18, after review pass 1). A requested row counts whoever's text moved, so a rebuild, a re-judge or a forget that marks a shared row puts the other thought out again until the row is derived again. Legacy counts as fresh. An id that is no thought reads not found, or forgotten where 139's ledger holds it. `docs/claim-validity.md` records the rule and the three choices, under "What is fit to act on (SMD-3900)".
- **`revalidate`**, a new read-scope tool over REST (`POST /v1/revalidate`) and MCP. Its body is `{thoughts: [{id, fingerprint?, seq?}]}`, up to 100, each with the version it was read at.
  - It makes one read of `thought_validity` for the distinct ids, lower-cased.
  - It answers each thought in the order asked, a repeat again: `held`, `now`, `moved`, `textMoved`, `seqMoved`, `auditUnread`, `eligible`, `reasons` and `othersMoved`.
  - `moved` compares what was held of the fingerprint and the newest audit seq: an edit, or any later event. `textMoved` compares the fingerprint alone, which folds case and spacing and is the stored key. Each is null where nothing of the kind was held. A seq held as null, a thought read at no event, is compared; where the audit log could not be read, the seq is not, and `auditUnread` says so. The fingerprint is compared in lower case, as the input is.
  - A thought superseded since answers unmoved and not eligible: the pointer is the newer thought's event.
  - A row the read did not answer, or a refusal of the call, is a fault. The input's own refusals: an empty list or more than 100 thoughts, an id that is no uuid, a fingerprint that is not 64 hex digits, a seq that is no whole number from 0, and any other key (validity's `version` object among them).
  - The MCP reply says the rule in a line, then each thought's verdict and where it stands against the version held. Its value is the read's JSON and quotes no thought.
- `tools.json`, the REST client's generated files, the server README's row and test-mcp's tool order carry the new tool.

**Why.** Hits carry ids, and no read let a client ask whether what it read still holds before a consequential step. The validity read (SMD-3887) labels; `docs/claim-validity.md` left what is fit to act on to this ticket.

**Held.**
- test-server [43]:
  - every combination of the three axes' states (216) against a restatement of the rule;
  - a seq held as null, the audit log unread (said in the value and the words), and a stored key in capitals;
  - the input's own rules: a null seq, a fingerprint trimmed and lower-cased, 64 hex digits, an unknown key, the bounds;
  - the decided cases by name;
  - a row stale only through other thoughts' edits not counted, and `othersMoved`: a row on the thought's own text counted, a requested row carried (one naming only another thought among them), a `moved` list that cannot be read counted, case folded, and the falling side still out on validity;
  - the version comparison, part by part;
  - the core read over a stub store: order, repeats, lower-casing, and each fault;
  - the reply's words and value.
- test-rest-sql [28b], both doors on a real database:
  - an unchanged thought, fit to act on;
  - an edited one, moved, its text moved;
  - a metadata change, moved, its text as held;
  - one superseded since, unmoved and not fit;
  - both sides of a pending proposal, the falling side contested and the standing side fit;
  - the standing side of another pending pair edited: it is out on freshness, its own text moved under the proposal's row, and the falling side names it in `othersMoved`;
  - the falling side then edited: it reads unresolved and stale on its own text, and the standing side stays fit, the falling side in its `othersMoved`; then an operator's rebuild of the falling side, and the standing side reads requested and is out (the third choice runs here on a proposal's row; a relation's and a section's rows go through the same per-row code, which [43] holds);
  - an unknown id, and nothing held;
  - a thought whose log holds no event: validity's version, seq null, passes back unmoved, and moved after an event;
  - a capture-only key refused 403, a malformed fingerprint and 101 thoughts refused 400, and an id and a fingerprint in capitals read as their lower case.
- test-mcp's tool order and test-client's per-operation input carry the tool.
- 47 mutants of the rule, the comparison, the core read, the input's own rules and the reply: 45 fail a row, and two crash the suite (the ids not lower-cased, on the fault it raises; a `moved` list that cannot be read left uncounted, on reading it as a list).

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The input refused the version validity gives a thought whose log holds no event (`seq: null`), so the call failed whole; a client that dropped the seq could not hold "at no event" | run-it | A seq held as null is taken and compared; where the audit log could not be read, the seq is not compared |
| 1 | "Never the side that would stand" was false: a proposal's lineage row names both texts, so once either is edited both sides read stale and are left out on freshness | run-it | The words say so, in the description, README, record, design doc and the rule's header |
| 1 | `textMoved` was said as "its text was edited", but the fingerprint folds case and spacing and is the stored key | cold-read | The words speak of the fingerprint |
| 1 | Preflight's validity row named only the validity tool, which revalidate shares a fault with | cold-read | It names both |
| 2 | With no fingerprint held, the reply said a moved thought's fingerprint was as held: an edit writes an event too | run-it | A move with no fingerprint held is said as a later event alone |
| 2 | With the audit log unread, the seq was not compared and the reply said "at the version held", nothing in the answer saying so | run-it | `auditUnread` in the value; the reply says an event since cannot be seen |
| 2 | The stored fingerprint was compared as stored, the input lower-cased: a key in capitals read as moved | run-it | Compared in lower case |
| 2 | The description, README and record named two of the input's refusals; validity's own `version` object, which the description pointed clients to, is refused as an unknown key | cold-read | Every refusal named, and the fingerprint and seq said to go beside the id |
| 3 | The reply's words for a seq not compared: "now seq none" where the audit log was unread, the log blamed where no seq was held, and a fingerprint alone said as "at the version held" | run-it | `seqMoved` in the value; each part said as compared or not, and "now seq unread" |
| 3 | A seq of null held from a validity read whose audit log was unread meant "unread", not "no event", and nothing told a client to drop it | cold-read | The description and README say to give no seq then |
| 4 | The third choice's words said the standing side stays in with no condition, and that the pass clears a requested row: an operator's rebuild of the falling side puts it out again, and no pass clears a generated section's row | run-it | The rule's header, description, README, record and design doc say when it goes out again, and who clears it |
| 4 | The reply said "stale only through" other thoughts where a row on the thought's own text was stale too | run-it | It says "also" there, and "only" where the others are the sole stale rows |
| 4 | A removed input reads as moved in 165's read, and the words said "edit" | run-it | "edited or removed" |
| 4 | No row held a requested row naming only another thought, nor the rebuild after the edit on a real database | cold-read | A [43] row, and the rebuild in [28b] |
| 5 | "An edit of either text leaves that so" was false: an edit of the standing side's own text counts, and it is out until an operator's rebuild; "a pending or failed re-derivation" said a wait that no pass ends | run-it | The design doc, the rule's header, the description and README say so; a [28b] row edits a standing side |
| 5 | Preflight's fourth validity message named the validity tool alone (no test pins it) | cold-read | It names both |
| 5 | The published fingerprint pattern refused capitals, which the server takes and validity can give | cold-read | The pattern takes either case; a [43] row reads the published schema |
| 5 | A thought whose forget ledger could not be read answers not_found, which the description did not say | cold-read | It says so |
| 5 | The fragment's sections were not the record's shape (`Tests.`; later PRs under `Not taken here.`) | cold-read | `Held.`, and `Not taken.` lists what was declined |

After the passes, a tidy read of the pull request's own code, while the files were open, with no change in behaviour. The reply's nested condition is `againstHeld`, plain ifs with the same words. test-server [43] reads its reply lines through one helper. The comments are wrapped at 120 columns.

**Not taken.**
- Revalidation on the validity tool: it stays labels-only, and revalidate is its own tool (the maintainer, 2026-12-18).
- Leaving out both sides of a pending proposal; counting only current and none as fresh; counting every stale row, or keeping only a proposal's standing side in: the maintainer's three choices, in `docs/claim-validity.md`.
- Every record kind's `unread` on each answer: revalidate carries `auditUnread`, which its comparison rests on; validity's read gives the rest (review pass 5).

The rest of SMD-3900 is later PRs: versions on the hits of search, list and fetch (PR 2), the eligible mode on those reads (PR 3), and the paired measurement (PR 4).

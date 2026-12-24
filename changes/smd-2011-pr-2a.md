---
type: added
bump: minor
tickets: [SMD-2011]
migrations: ["183"]
---

## Changelog

The reads now say when a thought stopped holding. Each result of `search_thoughts`, `search_thoughts_keyword`, `list_thoughts` and `fetch` carries `window`: `from` (its stated start, else when it was captured), `until` (when it stopped holding, null while open) and `closedBy` (the thought whose start closed it: the earliest that supersedes it, where `supersededBy` names the newest). A closed window is a label, and the thought is still returned. Over MCP it shows as `⚠ Expired <when> — closed by <id>` beside the Superseded line (`⚠ Valid until` where the end is still to come), and in fetch's title as `[expired <when>]` (or `[valid until <when>]`). The validity read carries the same window beside its state, and the window changes no state. Migration 183 (SMD-2011 PR 2a). The `valid_now` and `valid_at` filters come next.

## Record

The valid window on the reads (SMD-2011)

PR 2a of SMD-2011. The maintainer split PR 2 at its plan (2026-12-22): this PR is the window read and the labels; PR 2b is `valid_now` and `valid_at`, the docs on the two clocks and the lag, and the ticket's Verify mutants.
- PR 1 (migration 179, OB1 PR 1208) put the window on the row, and the sleep pass that closes it.
- PR 3 is the stated window, as an argument of `capture_thought` and `update_thought`.

**Why.** Since 179 a thought's window closes at sleep's window pass once a newer thought supersedes it, but no read showed it: a search, a page or the validity read said a thought was superseded, never when it stopped holding.

**Decided at the plan (2026-12-22, the maintainer; SMD-2011's comment of that date):**
- Each result carries `window: {from, until, closedBy}`. Over MCP a closed one adds `⚠ Expired <when> — closed by <id>` beside the Superseded line.
- `closedBy` is the earliest-starting superseder, the one the close was taken from (review pass 3 of PR 1), not 068's newest.
- The validity read takes the window as a field beside the state, and moves no state. Whether a stated end with no pointer leaves a thought out of `eligible` is PR 3's call.

**What it adds.**
- **Migration 183:**
  - `ob1_windows_of(ids)`, the labels' read of the window: `from` is `valid_from`, else `created_at`; `until` is `valid_until`; `closed_by` is the earliest-starting thought whose pointer names it, ties by id, and null while open.
  - `thought_validity`, carried whole from 165, with `validity.window`, the same rule written out in its body so the read needs no function beside `thoughts` (test-schema [166] holds the two to one answer). 183 is now its last definer.
- **The server:**
  - The store's `windowsAmong` and `core/windows.ts`, a best-effort label like `version`: a failed read gives `window: null` and one log line per reason.
  - The four reads carry `window`, and the validity tool's text has a `window:` line.
  - Over MCP: the `⚠ Expired` line on search_thoughts, search_thoughts_keyword and list_thoughts; `[expired <when>]` in fetch's title; and a note where a window was not read.
  - The tools' descriptions say what `window` holds and that it lags its pointer.
- **Preflight:** the remedies that named 165 as `thought_validity`'s last definer name 183 where it stands, and the validity row warns where a body from before 183 was applied by hand over it, where `ob1_windows_of` is missing or closed to the server's role beside a body that carries the window, or where the ledger records 183 and neither stands.

**The lag.** A window closes at sleep's next window pass after a pointer moves, not with the write (179). Until then a superseded thought reads an open window. With its pointer cleared, it reads a closed window with no `closedBy` until the pass reopens it, and the MCP line says so. With sleep off no window closes.

**Tests.**
- test-schema [166] holds 183: the rule, the lag, the validity read's window beside an unmoved state, 165's body unchanged but for the window's three pieces, and a re-apply that changes nothing.
- [150] now applies 165 itself, since 183 is the shipped read.
- test-rest-sql [47], through both doors: a window open until the pass, then closed at the earlier superseder's start, alike on the four reads and the validity read, and the MCP lines. test-server [50]: the core's read, a failed read's `window: null` said once a reason, and the lines. test-preflight: the validity row's warnings and the remedies naming 183.

**Review passes.** Three passes. The first (a cold read, a definitions and agent walkthrough, and a run-it reader over both doors) found the validity read failing whole without the pages' window function, and an end still to come labelled Expired. The second (a reader of the first pass's fixes and of the merge with main, and an operator upgrading a filled brain to 183) found preflight silent where the ledger records 183 and neither of its pieces stands. The third (the landing on main's new preflight, run on the merged tree, and a regression read of every consumer against main) found no defect, and reworded the validity text's lag line. A tidy after it (46 items: 41 from three readers by slice, 5 of mine) changed comments, test messages and pages, and one word of the window's description ("a thought superseding it began earlier", where "every" was wrong); no code.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The validity read called `ob1_windows_of`: with it dropped or closed to the role, every validity and revalidate call failed, and preflight read ok | run-it | the rule written out in `thought_validity`, held to one answer with `ob1_windows_of` by [166]; preflight warns |
| 1 | A window whose closer starts in the future read `⚠ Expired` | cold-read | `⚠ Valid until`, and `[valid until …]` in fetch's title |
| 1 | The line promised a reopening for a closed window no pointer names, which an end written by hand never gets | cold-read | the line reworded |
| 1 | A superseded thought's open window read, in the validity text, as contradicting its state | walkthrough | the line says sleep's window pass has not closed it |
| 1 | The mutant that drops a failed read's catch crashed test-server rather than failing a row | mutant | [50]'s row catches a throw |
| 2 | The ledger recorded 183, its function and thought_validity's window both gone, and preflight read ok | run-it | the validity row warns, the re-run its remedy |
| 2 | An end the guard admits and JavaScript cannot read (an unsigned five-digit year) read as Expired | cold-read | read as not ended |

**Follow-ups.** SMD-5664: fetch and search_thoughts_keyword carry no `supersededBy`, so before the window pass a superseded thought shows nothing there, and after it `closedBy` is the only pointer they give.

---
type: added
bump: minor
tickets: [SMD-2011]
migrations: ["182"]
---

## Changelog

The reads now say when a thought stopped holding. Each result of `search_thoughts`, `search_thoughts_keyword`, `list_thoughts` and `fetch` carries `window`: `from` (its stated start, else when it was captured), `until` (when it stopped holding, null while open) and `closedBy` (the thought whose start closed it: the earliest that supersedes it, where `supersededBy` names the newest). A closed window is a label, and the thought is still returned. Over MCP it shows as `⚠ Expired <when> — closed by <id>` beside the Superseded line, and in fetch's title as `[expired <when>]`. The validity read carries the same window beside its state, and the window changes no state. Migration 182 (SMD-2011 PR 2a). The `valid_now` and `valid_at` filters come next.

## Record

The valid window on the reads (SMD-2011)

PR 2a of SMD-2011. The maintainer split PR 2 at its plan (2026-12-22): this PR is the window read and the labels; PR 2b is `valid_now` and `valid_at`, the docs on the two clocks and the lag, and the ticket's Verify mutants.
- PR 1 (migration 179, OB1 PR 1208) put the window on the row and closes it in a sleep pass.
- PR 3 is the stated window, as an argument of `capture_thought` and `update_thought`.

**Why.** Since 179 a thought's window closes when a newer thought supersedes it, but no read showed it: a search, a page or the validity read said a thought was superseded, never when it stopped holding.

**Decided at the plan (2026-12-22, the maintainer; SMD-2011's comment of that date):**
- Each result carries `window: {from, until, closedBy}`. Over MCP a closed one adds `⚠ Expired <when> — closed by <id>` beside the Superseded line.
- `closedBy` is the earliest-starting superseder, the one the close was taken from (review pass 3 of PR 1), not 068's newest.
- The validity read takes the window as a field beside the state, and moves no state. Whether a stated end with no pointer leaves a thought out of `eligible` is PR 3's call.

**What it adds.**
- **Migration 182:**
  - `ob1_windows_of(ids)`, the one rule for the labels and the validity read: `from` is `valid_from`, else `created_at`; `until` is `valid_until`; `closed_by` is the earliest-starting thought whose pointer names it, ties by id, and null while open.
  - `thought_validity`, carried whole from 165, with `validity.window`. 182 is now its last definer.
- **The server:**
  - The store's `windowsAmong` and `core/windows.ts`, a best-effort label like `version`: a failed read gives `window: null` and one log line per reason.
  - The four reads carry `window`, and the validity tool's text has a `window:` line.
  - Over MCP: the `⚠ Expired` line on search_thoughts, search_thoughts_keyword and list_thoughts; `[expired <when>]` in fetch's title; and a note where a window was not read.
  - The tools' descriptions say what `window` holds and that it lags its pointer.
- **Preflight:** the remedies that named 165 as `thought_validity`'s last definer name 182 where it stands, and the validity row warns where a body from before 182 was applied by hand over it.

**The lag.** A window closes at sleep's next window pass after a pointer moves, not with the write (179). Until then a thought reads `supersededBy` with an open window. With its pointer cleared, it reads a closed window with no `closedBy` until the pass reopens it, and the MCP line says so.

**Tests.**
- test-schema [165] holds 182: the rule, the lag, the validity read's window beside an unmoved state, 165's body unchanged but for the window's three pieces, and a re-apply that changes nothing.
- [150] now applies 165 itself, since 182 is the shipped read.

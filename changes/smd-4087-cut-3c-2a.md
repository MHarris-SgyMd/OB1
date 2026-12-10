---
type: changed
bump: patch
tickets: [SMD-4087]
migrations: []
---

## Changelog

The agent runner's `live-run.ts --execute` is split into pieces the schedule's tick will call (loading the config and keys, taking a ticket, step 0, and the run on a taken ticket), with its order and words unchanged, and the live run says whose claim was in the way of a claim it couldn't make (SMD-4087).

## Record

The execute path shared: `live-run.ts --execute` as pieces the tick calls, and whose claim was in the way (SMD-4087)

Cut 3c-2a of SMD-4087. Cut 3c-2, the tick, is split in two: 3c-2a the execute path shared (this cut), 3c-2b the tick (`tick.ts`).

**What changed in cut 3c-2a.**
- **`live-run.ts`'s execute path as pieces.**
  - `loadRunner`: the checks before any request (the risky environment, the runner's private directory, the config and the keys, the REST URL, the App with a publish), and the readers over them.
  - `takeTicket`: the board's row, agent-ready to execute, the brief (`ticketFor`), and a publish's reads before the claim over a git home made only once they are reached, each refusal with its code; the `Taken` it returns says the mode it was taken in and whether a publish's reads were made.
  - `execEnv`: the hook's secret scanner and the publish's wiring, keeping its git, which the tick hands `takeTicket` so the reads and the push are one git.
  - `stepZero`: the brain's tier, then the reconcile, its lines said; a publishing run without the publish's wiring refused, never step 0 holding every published run unsaid.
  - `runTaken`: first what the other pieces vouch for (a ticket taken to execute, a publish's reads made, its wiring there), then the same-ticket rule (`heldAfterStepZero`, the ticket read again), the Anthropic key, the probe stamp, the bot identity, and `liveRun`, its lines said.
  - `--execute` runs them in its old order: the ticket taken and a publish's reads made before the lock, step 0 under it. The refusals' and problems' words come without the `live-run:` prefix, which `main` prints as before; `stepZero` and `runTaken` print their own lines too, the run's with `live-run:`.
- **Whose claim was in the way** (`live.ts` `LiveResult.claimBlock`, `claimBlockOf`): at stage `claim`, `other-key` for another key's live claim, `own-key` for one of the runner's own key (an orphan of an earlier run that step 0 missed; any entry the brain marks its own, named or not), `none` for a refusal or failure that was no claim in the way, or a WORK_CLAIMED naming no holder it can read (an entry the parser can't read names no one).

**Why.** The tick (cut 3c-2b) takes the lock, runs step 0 and reads the gates before it chooses a ticket, then runs it. With `--execute`'s steps in one function it would either copy them or run step 0 a second time. The design sends a tick refused by another key's claim to its next candidate, and stops it for a person on its own key's (docs, "A run, step by step", step 3), which needs the live run to say which.

**Held, for cut 3c-2a.**
- `live-run.ts --self-check`, 204 (177): every case passes unchanged through `main`, the pieces' order and words held by them; and the pieces alone: `loadRunner` reading the config and keys, its mask hiding each key, its fetch following no redirect, and refusing a risky environment, a config with no `restUrl`, a publish with no App and an open runner directory; `takeTicket` refusing a ticket not on the board, one not agent-ready to execute (taken to plan), one whose brief doesn't read, a Linear error quoting the key (masked), a publish with no git to read with (a NO line to plan), and a branch in the way whose name carries a key (masked), taking one that does, and making a git home only once a publish's reads are reached; `execEnv` keeping the git it is given and wiring a publish over it; `stepZero` refusing a publishing run without its wiring, and masking a key its lines carry; `runTaken` refusing a ticket taken to plan, a publish without its wiring or its reads, no Anthropic key and one others can read (no case goes past the key: the developer git it reads next is macOS's).
- `live-check.ts`, 158 (150): another key's claim said `other-key`, the runner's own key's `own-key`, both together `own-key`, an entry marked its own though it names no one `own-key`, a refusal naming no holder or none it can read `none` (its words naming no empty holders), and a claim that failed with none in the way `none`.
- 37 deliberate breakages (mutants) of the pieces and `claimBlock`: 36 killed. Five (the risky environment, the missing `restUrl`, agent-ready, a brief that doesn't read, the key's mode) survived the cases through `main` alone at first: no case had pinned them before the split either. The one that survives, a publish's reads always counted made, is equivalent for a caller that hands both pieces one `Loaded`: they count only for a ticket taken to plan, which `runTaken` refuses first, or one taken with no publish, whose run has no publish to check them for.
- A differential run of the old `main` against the new (the run-it lanes): 244 cases in review pass 1, and 279 in passes 2 and 3, through runs past the probe stamp to the claim, across every refusal and path, in `--plan` and `--execute`, with a publish and without, the same exit code, lines, requests, spawns, temp directories and state in each.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `runTaken` ran any `Taken`: one taken to plan (not agent-ready, a publish's refusals only lines), or a publish whose reads before the claim were never made or whose wiring was missing, which `mainIn` had kept together but a caller building the pieces apart could not (both lanes) | cold read, run-it | the `Taken` says its mode and whether a publish's reads were made; `runTaken` refuses otherwise; `takeTicket` refuses a publish with no git to read with |
| 1 | A WORK_CLAIMED naming no holder it can read said `other-key`, so the tick would go on as if another key held it, an orphan of its own skipped unsaid; mixed holders had no case (both lanes) | cold read, run-it | `none`; pinned |
| 1 | The git home was made before the ticket was taken, a ticket refused before a publish's reads making and removing an empty directory | cold read | made only once the reads are reached |
| 2 | The lazy git home works only in `main`'s order: the tick builds the env and runs step 0 before it takes a ticket, so it would get no publish wiring, and step 0 would hold every published and owed run unsaid (both lanes) | cold read, run-it | `stepZero` refuses a publishing run without the wiring; the env keeps its git for `takeTicket` |
| 2 | A WORK_CLAIMED whose entries can't be read (null, a string, an empty object) still said `other-key`: the parser reads each as an empty holder (both lanes) | cold read, run-it | entries naming no one count for nothing |
| 2 | The brief problem's mask, the mask on a publish's joined refusal and the fetch's no-redirect had no case that failed without them; to plan, a publish with no git said nothing | run-it, cold read | pinned; a NO line |
| 3 | Pass 2's filter dropped an entry the brain marked the runner's own when it named no one, so beside another key's entry the answer was `other-key`, an orphan of its own skipped unsaid; such a refusal's words named empty holders (both lanes) | run-it, cold read | its own key wins before the filter; the words name only named holders |
| 3 | `execEnv` keeping its git, which only the tick reads, and step 0's lines' mask (older than this cut) had no case that failed without them | cold read, run-it | pinned |

**Tidied while the files were open.** Two tidy readers' 23 items: docblocks brought to the code after three passes (`runTaken`'s guards in the order it checks them, `execEnv` no longer said to check the brain in the README and the design entry, "only with a publish" for the tick's sake), wrapped at 120 columns; `runBot` read only where the plan uses it, `takeTicket`'s two publish branches under one test, the ticket's id read once; in the suites, helpers for the stub claim replies, the loads, the issue stubs and the publishing takes, an unread output array and a cast dropped, the cases put in the order the code checks them, and the case of a brief that doesn't read given its assertion. No behaviour changed.

**Not taken.**
- Seven steps after the probe stamp (the claim's label and lease, the temp directories' removal, the bot identity, the run's lines and exit code) can't be reached by a case: none was pinned before the split either, and a case past the stamp needs a probe stamp and `/private/tmp`. The run-it lanes' differential reached them, and they agreed (review passes 1, 2).
- `main` making its git home late is pinned on `takeTicket`, not through `main`: a home made early is made and removed with no output changed, which no case sees (review pass 3).
- `runTaken` and `stepZero` assume the bare repository is held and swept, and the caller makes and removes the git home: the tick (cut 3c-2b) does both, as `main` does (review pass 1). A `Taken` can be built by hand, not through `takeTicket`: the guards hold for a caller using the pieces, not one forging their results (review pass 2).

**Follow-ups.** Cut 3c-2b, the tick; cut 3c-3, the launchd job and the rotation notes.

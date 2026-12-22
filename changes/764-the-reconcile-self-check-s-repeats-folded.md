# 764. The reconcile self-check's repeats folded — one duplicate removed, misplaced cases moved, two sections merged, setup held once (SMD-4819)

**What changed.** In `scripts/agent-runner/reconcile-check.ts`:
- **A duplicate folded.** "A run that stopped during its publish, its PR not found: its claim renewed meanwhile" ran the same two worlds and stubs as the loop in "a run that stopped during its publish: the App's PR from its branch makes it published; none leaves it", and only added the renewal. The loop now asserts the renewal, and the section is gone. Its other two cases move: the link the live run already owed joins the stopped-publish section, and the orphan token whose claim the brain no longer has joins "a claim token no record names", where it writes its token through that section's `orphanToken` (its ticket SMD-12 where it was SMD-7, which nothing asserts).
- **Misplaced cases moved.**
  - The stopped publish whose token is gone moves from "a token gone with its release owed…" to the stopped-publish section.
  - The finished record with a token left beside it moves from "a read or write that throws while settling a published run…" to "a token left after its record said how the claim ended…". There it runs outside the section's root guard, since it sets no directory's mode. Run as root, the self-check now runs it too, and the guard's skip line names the one case it still skips.
- **Two sections merged.** "Past the lease's end, nothing is written to the ticket until the check completes" and "past the lease's end, every way the check stops short holds the ticket's writes back" become one section, titled for what it holds: four ways the check stops short (a listing or renewal that fails, the brain down, the token unreadable) and both within-lease controls. Main's second title said "every way"; a token gone with its PR unread holds too, and no case tests it (SMD-5329). The two cases for a bound that can't be read move to the bound section, now titled "the lapse bound with no lease's end known is a day from the run's start; with a start that can't be read, the runner's own claim's making, and with that unlisted too, every other claim counts". The case for a bound read from the run's start moves there from the listing section too, its row saying "its start plus a day" where it said "its start plus its lease": the bound is a day from the start (`LEASE_DAY`), and this world's token is a week. This case passes under either bound, since the other claim was made after both; the case beside it, two days after its start, is the one that holds the day.
- **Setup held once.**
  - `pubDeps(w, f, g, gs)` replaces `deps(w, f, g, [], {}, gs)` at 147 calls (148 on main, the duplicate's one removed with it). The ticket called it `pub`; `pub` already names a local in one section and in `stubPub`.
  - `renewLease(calls)` replaces the renewal body's `lease_seconds` parsed inline at 4 places. It sits beside `commentBody`, not beside `releaseReason` as the ticket put it: its first use comes before `releaseReason` is defined.
  - `commentBodies(calls)` replaces the bodies mapped from the GraphQL calls at 3 places.
  - `PR15` replaces the App's PR 15 literal at 5 places.
  - `legacy()`, built in two sections, is defined once beside `settled`.
  - `updates` is hoisted beside `comments`, since a moved case uses it in an earlier section.
  - `head: H` is dropped from the 76 GitHub-stub arguments that passed the stub's own default head. The two left are record fields.
  - One `deps(…, [], {}, null)` and three `pubDeps(…, {}, {}, {})` lose their spelled-out defaults.

Sections: 62 to 60. Lines: 1,796 to 1,792, then 1,796 again with the five comments the tidy read added.

**Why.** SMD-4087's cut 3b-3b and its five review passes each added sections for what they fixed. The cut's boyscout pass left the repeats, and the cuts after it added cases to the same file. The ticket's counts were taken at cut 3b-3b's head; this change counted them again at main's head (a2e4cb600), where the later cuts had raised some of them.

**Held.**
- The self-check passes: 371 rows, against 373 on main. Of main's rows, the two "renewed, nothing else" rows are gone, and the loop's two rows now say "…its claim held and renewed meanwhile". The moved token-gone row now reads "its token gone: GitHub read first, not settled blind", as its section names the stopped publish, and the moved start-bound row says "plus a day". Every other row's text is unchanged.
- `bunx tsc --noEmit` in `scripts/` passes.
- Mutants: the tidy specs of SMD-4087's cuts 3b-3b, 3b-3c and 3b-3d whose check is this file were run on main and on this change: 216 specs (104, 107 and 5), of which 214 apply. Those 214 fail the self-check on both trees, each the same rows on both, the renamed rows mapped. No mutant fails either removed row on main. The two that don't apply are cut 3b-3b's "adopt: published at once without its PR read" and "p2: publishing not kept held": their anchors no longer match `reconcile.ts` on main.

**Tidied while the files were open.** After the three passes, a tidy read added five comments in the check: a doc for `commentBodies` and a truer one for `pubDeps`, and notes on why the start-bound case is not the day's test, why the merged section's controls are within the lease, and why the leftover-token case sits outside the root guard. The transpiled file is unchanged.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | The root guard's skip line still said "the leftover-token case" after a second leftover-token case moved outside it | cold-read | the skip line names the one case it skips |
| 1 | The start-bound case stayed in the listing section, its row saying "plus its lease" for a bound of a day | cold-read | moved to the bound section, its row saying "plus a day" |
| 2 | The bound section's title said "with no start" for a start that can't be read, and left out its third rule; the merged section's said "every way it stops short" for four | cold-read | both titles say what their cases hold |
| 2 | The merged section's worlds were named `b`, `t` and `d`; the moved orphan case wrote its token inline beside its section's `orphanToken` | cold-read | the worlds renamed; the case uses `orphanToken` |
| 3 | The merged section's title had a plural subject and a singular verb | cold-read | reworded |

**Follow-ups.** SMD-5318: the owed-publish section, 248 lines of six topics, and the setup the cuts after 3b-3b repeat in it, which this ticket did not name. SMD-5329: no case holds the token-gone, PR-unread hold past the lease's end, which was so on main too.

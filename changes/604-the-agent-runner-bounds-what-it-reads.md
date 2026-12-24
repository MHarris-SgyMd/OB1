# 604. The agent runner bounds what it reads of a worker's branch before any diff — a 255 KiB bundle expanded to a 1.6 GB diff string (SMD-4635)

**What changed.**

- **`size.ts`**, new.
  - **`sizeProblem`** checks the imported branch, `base..head`, before any diff:
    - at most 100 commits (`COMMITS_CAP`), each with one parent;
    - each commit object at most 64 KiB (`COMMIT_OBJECT_CAP`);
    - no blob any commit adds or changes over 1 MB (`FILE_CAP`, the gate's own "no file over 1 MB"), an intermediate commit's included. Each commit is read against its own parent's tree, so a base's big file the branch never touches is not counted. A mode change alone counts as a change: the gate's `diff-tree` lists it, and reads its blob;
    - the distinct blobs the commits add or change at most 64 MiB in all (`BLOBS_CAP`), and at most 2,000 of them (`FILES_CAP`): the gate reads each whole, once by its id, for a NUL, however small its patch, with two git processes each;
    - the commits' own patches at most 16 MiB in all (`PATCH_CAP`), summed as the gate's secret scan holds them, decoded.

    It learns blob sizes from `ls-tree -l`, so no blob's content is read to size it. A blob over the cap is refused before any patch is printed, so git never diffs one.
  - **`boundedDiff`** takes the net diff with the gate's flags, read up to the size cap and no further, then measures it as the gate does (the decoded text's UTF-8 length). A diff the gate would find over the cap is refused here too. A cap below a byte is refused.
  - **Every read it makes is bounded itself:** the commit list and each tree listing (4 MiB each, `LISTING_CAP`), and each patch. It holds two parsed trees at most at once, a commit's and its parent's.
  - **Each read is bounded in the bytes git writes** (`stdoutBytes`). The patch total is summed as the gate holds it, decoded, where an invalid UTF-8 byte counts three: never less than what git wrote, so the next read's bound stays inside the cap. When the cap is used up, the next patch is refused unread: Bun reads a `maxBuffer` of 0 or below as no bound.
  - **A bound lost on the way fails loudly.** Each answer says the bound it was read under (`boundBytes`). A bounded read refuses one read under another bound, or none, as a wrapper passing on the args alone would give, rather than read whole.
  - **An overflow says which stream passed the bound.** git's messages past it are said as such, not as an answer over the cap.
  - **What it says is printable:** stderr and the worker's file names go through `guard.ts`'s `shownText`, as the gate's do, cut by code point.
  - **Each refusal names its bound** (`BOUND_WORDS`): commits, parents, object, file, tree (a commit's file listing over 4 MiB), patches, blobs, files, diff, or unread. A commit listing past its cap can only be a commit's parents, so it is `parents`. The tree of the commit the branch started from (main's) past its cap is the runner's, `unread`: no worker wrote it. A read that failed (`unread`) is said as one, not as a bound the branch is over, and records no bound.
  - **The caps sit far above what this repo's branches take.** Over the last 150 merged PRs: at most 29 commits, a 17 KB commit object, 1.9 MB of patches in all, 38 MB of changed blobs of 1 MB or under (median 3.4 MB), 173 distinct changed blobs (median 23), a 208 KB tree listing and a 712 KB net diff.
- **`gate.ts` `GitRun`** takes an optional `maxBytes`: git is stopped once either output passes it, and `overflow` says so. Over the bound, `overflow` is true even when git had already exited 0 with its whole answer, so a bounded call checks it before the exit code.
- **`live-run.ts` `gitRunner`** passes `maxBytes` to Bun's `maxBuffer`. Past it, Bun stops git with SIGTERM, holding at most a pipe's read past the bound. It reports `stdoutBytes`, the bytes as read, and refuses a bound below a byte without starting git. Calls with no bound are read as before.
- **`run.ts`.**
  - After the import, `sizeProblem` then `boundedDiff` run before the diff is written or the review starts. A branch over a bound is a work failure at the review step, with no diff kept, no review session and no gate. The record keeps the bound's key (`record.ts` `bound`), and the note the problem in full. `takeDiff` is gone.
  - **The hand-back comment** (`live.ts`) names the bound in the runner's words, and never a file name.
  - **`takeResume`** checks a resume the same way, before it is takeable. A resume over the bounds, or whose diff is over the cap, is not taken, so the reviewed commit is gated. Its note says the resume's branch is over the bounds, which bound, and the problem in full, not that its bundle was unusable. Before, a resume whose diff failed was still taken, and gated beside the first run's diff.
  - **The review's second read** (SMD-4573 PR 2, OB1 PR 924, merged into this branch): the resume's own changes it reads are diffed up to the size cap as well, so a resume whose own changes are over it is not taken. The diff kept after a taken resume is the bounded net diff `takeResume` took. `takeDiff` was the last unbounded diff, and is gone.
- **What bounds the gate's reads** (SMD-4573 left that to this ticket): the gate reads only a commit these checks passed, by its id.
- **Docs:**
  - `docs/agent-runner.md`: step 6, the review; blocker 7 and cut 3b-2b say SMD-4635 is met.
  - `scripts/agent-runner/README.md`: the run's paragraph; cut 3b-2b says SMD-4635 is met.

**Why.** `takeDiff` buffered the branch's whole textual diff before any size check: in memory, beside the record, and fenced into the review's brief. The gate's size checks came only after the review. SMD-4087 cut 3b-2a's review pass 7 built a 255 KiB bundle of four 256 MiB files of `a\n`. It passed the copy-in, `git bundle verify` and the import. Its diff was then a 1.61 GB string, taking 82 s at 5.9 GB peak memory. With more files the diff passes Bun's string limit, and the throw escapes `run()`. A worker can build such a commit for nothing in its sandbox.

**Held.** `run-check.ts --self-check` (289 assertions on this head with main's, 41 of them this change's), on a real bare repository, three rows in `live-run.ts --self-check` and two in `live-check.ts --self-check`.

- **A commit adding a file over 1 MB** ends the run as a work failure: no review session, no diff kept, no gate. git is never asked for a diff or a patch of it.
- **Two files each under 1 MB whose diff is over the cap** end the run the same way. The diff was asked of git with the cap as its bound.
- **The ticket's bomb, scaled down:** a 33 KB bundle whose commit holds a 32 MiB file of `a\n` is refused in under a second, with no diff or patch of it asked of git.
- **Intermediate commits:** a file over 1 MB that one commit adds and the next removes is refused, though the net diff is small. So are 101 commits, a commit object over 64 KiB, commits whose patches come to more than 16 MiB though each file is under 1 MB, and a merge.
- **Within the bounds:** a branch beside a 3 MB base file it doesn't touch passes the bounds and the gate. So does a branch started before main changed its big file: it is read against its own parent, not the new base.
- **A resume** over the bounds, or whose diff is over the cap, is not taken: the reviewed commit is gated, its diff kept, its findings open. So is one whose own changes are over the cap (one 600 KB file swapped for another), with no second read run.
- **`sizeProblem` and `boundedDiff` alone:**
  - a diff of exactly the cap is taken whole, and one past it refused;
  - a size that can't be read, and a listing past its cap, are problems, not passes;
  - git's messages past a bound are said as such, and past a patch's bound are the patch cap's, the bound that stopped git;
  - a size in a tree listing that is no number is a failed read, not a NaN that would switch the totals off;
  - a cap of 0 is refused as the runner's setting, not the branch's diff, with git never asked;
  - 17 files of 900 KB of 0xFF bytes: 15 MB as git writes them, read under the cap, but 46 MB as the gate's secret scan holds them, so over it;
  - a branch commit's tree listing past its cap is the `tree` bound, not a failed read; the base's is the runner's failed read; a commit listing past its cap is the `parents` bound;
  - a commit adding 2,001 small files is refused, every byte cap within;
  - a git that drops the bound is refused, for the patches and the diff alike;
  - with the cap used up, the next patch is refused, and no patch is asked with a bound below a byte;
  - a diff of 400 KB as git writes it, 1.2 MB as the gate measures it, is refused as the gate would refuse it;
  - a file name with an escape sequence and a bidi override is shown printable;
  - a base file over 1 MB whose mode alone changes is refused;
  - a branch of two commits lists three trees, its base's and each commit's once.
- **The gate's whole-blob reads:** commits whose patches are small but whose new blobs pass 64 MiB in all are refused.
- **A read that fails** ends the run as a read failure, with no bound recorded. A resume whose read fails is not taken, said as a read failure.
- **`gitRunner`** says an answer passed its bound, even one git finished. Under the bound, or with none, it doesn't. It counts ten 0xFF bytes as ten, not the thirty they decode to, and refuses a bound of 0 without starting git.
- **The hand-back** names the bound a run ended over, in the runner's words, with no file name; a bound it doesn't know reads as "see the record".
- **48 mutants, every one killed** (the first 18 less one, review pass 1's eleven less one, pass 2's seven, pass 3's five, pass 4's four, pass 5's three, and two for the merge with the second read), again on the merged tree:
  - no pre-check, for the first run or a resume;
  - the review's or a resume's diff unbounded, or an over-cap diff taken as read;
  - a base's big file read as changed;
  - a commit read against the base, not its parent;
  - the per-file cap off by one;
  - no commit-count, commit-object or parent-count check;
  - patches unbounded or not summed, or read before the blobs are sized;
  - a listing's overflow or an unreadable size passed;
  - `gitRunner` unbounded, or never saying it overflowed.
  - Review pass 1:
    - patches counted decoded, or a used-up cap read unbounded;
    - stderr's overflow read as stdout's;
    - names shown raw;
    - no gate measure on the diff, or a cap below a byte taken;
    - the bound not recorded, or not named in the hand-back;
    - a resume's refusal said as an unusable bundle;
    - `gitRunner` taking a bound below a byte, or counting decoded bytes.
  - Review pass 2: a mode change alone not read as a change; no blobs cap, or blobs not summed; no tree reuse, or the last tree never kept; a read failure, first or resumed, said as over the bounds.
  - Review pass 3: patches summed as git wrote them, or no total check; a tree over its cap said as a failed read; a dropped bound not noticed; `gitRunner` saying no bound it read under. Pass 1's "patches counted decoded" is now the rule, so it goes.
  - Review pass 4: no files cap; the base's tree over its cap blamed on the branch, or every tree read as the branch's; an octopus listing said as a failed read.
  - Review pass 5: a size that is no number summed; a patch's stderr past its bound said as a failed read; a bad cap blamed on the branch's diff.
  - The merge with the second read: its diff of the resume's own changes unbounded; a taken resume keeping the first run's diff.
  - "An over-cap diff taken as read" is dropped, as equivalent now. An overflow of the diff's stdout leaves more than the cap in hand, which the gate's measure refuses.

**Held by no row:** that git is never asked for a merge commit's own patch. It holds because `sizeProblem` refuses on the parent count before it asks for any patch; the merge row checks the refusal and its bound.

**Measured after.** The ticket's bomb at full scale, rebuilt (four 256 MiB files of `a\n`, a 261,481-byte bundle), copied in, verified and imported as the run does, then read through the runner's own `gitRunner`:
- `sizeProblem` refused it in 0.04 s, with no memory added, naming all four files.
- `boundedDiff` alone, were the pre-check skipped, stopped git in 1.6 s, with 4 MiB added.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The patch bound could be switched off: a cap used up, or overshot by counting decoded bytes, gave Bun a `maxBuffer` of 0 or below, which it reads as no bound | cold read | review pass 1 |
| 1 | The worker's file names reached the record's notes and the operator's terminal unsanitised | cold read | review pass 1 |
| 1 | An overflow of git's stderr read as the answer over the cap | cold read | review pass 1 |
| 1 | The pre-check measured the diff as git wrote it, the gate as decoded, so a diff could pass one and fail the other after a paid review | cold read | review pass 1 |
| 1 | A run ended over the bounds named no reason in the hand-back comment | cold read | review pass 1 |
| 1 | A resume over the bounds was said as an unusable bundle, its reason cut at 200 characters | cold read | review pass 1 |
| 2 | The pre-check kept every commit's parsed tree, up to 101 of 16 MiB each, so it could itself hold gigabytes | cold read | review pass 2 |
| 2 | The gate reads every changed blob whole, so small patches over many big files could cost gigabytes of reads the bounds didn't cover | cold read | review pass 2 |
| 2 | A mode change alone to a base file over 1 MB passed the pre-check, then failed the gate after a paid review | cold read | review pass 2 |
| 2 | A git read that failed was said as the branch over the bounds, in the hand-back too | cold read | review pass 2 |
| 3 | A tree listing over its cap was said as the runner's failed read, not a bound the branch is over | cold read | review pass 3 |
| 3 | The patch total was counted as git wrote it, while the gate holds it decoded, up to three times more | cold read | review pass 3 |
| 3 | A git that dropped `maxBytes` read whole with nothing to show for it | cold read | review pass 3 |
| 4 | No cap on the number of files: the gate starts two git processes per changed blob, so a branch under every byte cap could keep it busy for an hour | cold read | review pass 4 |
| 4 | A commit listing past its cap (an octopus) was said as a failed read | cold read | review pass 4 |
| 4 | The base's own tree past its cap would have been blamed on every worker | cold read | review pass 4 |
| 5 | A size in a tree listing that was no number became NaN, and switched the totals' checks off | cold read | review pass 5 |
| 5 | Near the patch cap, a warning git prints first stopped it on stderr, said as a failed read | cold read | review pass 5 |
| 5 | A size cap below a byte, the runner's setting, was blamed on the worker's diff | cold read | review pass 5 |

**Tidied while the files were open.** After the fifth pass, docblocks, comments, two row labels and the record were brought up to the code, and repeated test steps shared, with every mutant verdict the same.

**Not taken.**
- **Sharing the pre-check with the gate.** SMD-4573 PR 1 (OB1 PR 918) rewrote `gate.ts`'s per-commit reads, and has merged; this change sits on it, touching only `GitRun`'s type and a comment there. The gate reads only a commit the pre-check passed, so its reads are bounded by construction, and `FILE_CAP` repeats its 1 MB. SMD-4648 may change that rule. If it does, both change.
- **A default bound on every git call.** A cut-off answer that a caller doesn't check would read as a short one: a secret scan of a truncated patch would pass. Bounds go only where the caller reads `overflow`.
- **A `contrib/` branch name** (review passes 2, 4 and 5): the maintainer's branches take their own prefix (SMD-4653).
- **A read that fails, ended as an environment failure** (review pass 5): once the worker's session has started, any failure is a work failure (run.ts, docs "On a failure"), so a failure that repeats every run can't take the ticket at every tick.
- **`gitRunner`'s words for a bound below a byte** (review passes 4 and 5): `size.ts` never asks one (both its callers refuse it first), so no bounded read meets that refusal.
- **The first bundle's copy beside the record.** It is kept as before, bounded by `BUNDLE_CAP` (1 GiB, compressed), as the run's evidence. The diff is what is no longer written.

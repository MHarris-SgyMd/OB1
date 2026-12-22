# 674. The agent runner's per-file cap holds to files the base doesn't already hold over 1 MB — it refused any branch editing one of the repo's four source files over that size (SMD-4967)

**What changed.**

- **`size.ts`:**
  - `fileCapProblem` is the rule, and both the pre-gate bounds and the gate apply it to every blob any commit adds or changes. A file over `FILE_CAP` (1,000,000 bytes) passes only when all of these hold:
    - it is a regular file in the branch, at a path holding no U+FFFD;
    - the base holds a regular file over `FILE_CAP` at the same path;
    - it is at most `GROWTH_CAP` (256 KiB) bigger than that file, measured against the base in every commit, not against each commit's parent.
  - Otherwise the rule names the case: not a regular file (with its mode, and the base's size where it holds the path); a path holding U+FFFD; no regular file over the cap at that path on the base (a new file, or the base's big file under another name); pushed over from the base's size; or grown more than the bound.
  - **Twin paths.** The runner reads git's paths as UTF-8, so two paths whose bytes aren't (`p\xfe`, `p\xff`) both read as `p�`. `parseTree`, keying a tree by that name, let one entry hide the other from every bound. It now answers `twins`, and `sizeProblem` refuses the commit under a new bound, `names` ("two paths in a commit that read as one name"); twins in the base, or in the commit the branch started from, are a failed read. Across trees, the base's `big\xff.ts` deleted in the commit that adds `big\xfe.ts` reads as the same name, so a path holding U+FFFD takes no allowance. The hiding predates this change, but this change gave a hidden twin an allowance to take.
  - `sizeProblem` reads the base's tree first and keeps it for the rule; in a run it is also the first commit's parent's, so no extra tree is listed. A refusal of it names it as the base's.
  - `parseTree` is the `ls-tree -l` parser, now shared with the gate. `BOUND_WORDS` says the new rule (`file`) and names `names`.
  - **`BLOBS_CAP`** is 256 MiB, up from 64 MiB. Each edit of a big file is a blob the gate reads whole, and `db/test-live.ts` is 3.6 MB: 64 MiB refused a branch on its 19th commit editing it. 256 MiB holds about 70. `sizeProblem` takes the cap as an argument, defaulting to `BLOBS_CAP`, so the self-check holds that bound at 64 MiB and 16 MiB rather than write hundreds of megabytes; a cap that is no finite positive number is refused as the caller's.
- **`gate.ts`:**
  - The base's names are read with sizes (`ls-tree -l`); a listing that doesn't parse, or holds twins, is a failed read.
  - The check is renamed `no file over 1 MB but the base's own, grown within its bound` (`FILE_CHECK`). Each failure names the file, its size in the branch and, where the base holds a file at the path, its size there, and the rule.
  - A big file the rule allows is read whole for a NUL, as any other blob is, so an edit of a binary one still fails `no binary file in the diff`. A blob the cap refuses is never read whole (`readBlob` split into `sizeOf` and `nulIn`).
  - A path that fails the path check (not plain ASCII, a hidden character, a Windows name) has its blob left unread: the gate has failed already, and only a plain ASCII path is sure to read as `size.ts` keyed it.
- **Docs:** `docs/agent-runner.md`'s bounds and "The gate"; `scripts/agent-runner/README.md`'s bounds sentence.

**Why.** On 2026-12-08, the first day of the schedule (SMD-4087 cut 3c-3), two of three runs were work failures at the bounds check, each a small fix:
- SMD-3330's worker edited `scripts/check-consistency.ts` (1,293,271 bytes after; 1,293,610 on main);
- SMD-3785's worker edited `server-portable/test-server.ts` (1,126,119 bytes after; 1,124,738 on main).

CLAUDE.md refuses binary blobs over 1 MB; the runner refused text too.

The growth bound: of the 377 changes merged to those four files while over 1 MB before and after (each file whose blob changed, in each merge on main's first parent, to 2026-12-08), one grew one by more than 256 KiB: OB1 PR 655, by 270,186 bytes to `db/test-live.ts`. OB1 PR 656 made `scripts/check-consistency.ts` at 1,067,477 bytes, a new file, which the rule refuses at any size over the cap. The most commits one merged PR made to the four files is 13 (OB1 PR 655); a run's worker makes one to three.

**Held.** `gate-check.ts` builds a base holding a 1.2 MB text file, a 1.2 MB binary file and a 999,990-byte one, and gates each branch at a 3 MB diff cap (a run's is 1 MB, under which deleting the 1.2 MB file fails the diff's own cap, as before this change). On it:
- an edit to the text file passes the whole gate, as do a mode change alone, a shrink with a mode change, and a delete;
- growth of exactly 256 KiB passes, and a byte more fails, naming both sizes and "grown more than"; two commits that each grow it 200 KB fail; a commit in the middle grown past the bound fails, though the last is back within it;
- a new text file over 1 MB fails, even one holding the base file's very bytes, as does the 999,990-byte file pushed to 1,000,010;
- an edit of the binary file, or a mode change alone, passes the cap and fails as binary; a new binary file fails the cap; a NUL added past the text file's first 1 MB fails as binary;
- twins (`big\xfe.ts` beside `big\xff.ts`, in both orders) are refused by the bounds as `names`, and the gate fails the path without reading its blob; the base's twin deleted in the commit that adds the other takes no allowance; a base holding twins is a failed read for both;
- a base listing that doesn't parse is a failed read.

Every per-file-cap branch on the first base is also run through `sizeProblem`: both pass, or the gate's cap check fails and `sizeProblem` refuses on the per-file cap itself. The twin branches sit on bases of their own and outside that check, as they must: there the gate's cap check passes, the path unread, while the bounds refuse. `fileCapProblem`'s cases and `parseTree`'s, twins among them, are unit-held.

`run-check.ts` holds the same on `sizeProblem`:
- the base's 2 MB file edited, or its mode alone changed, is within the bounds; grown by exactly 256 KiB too, and a byte more is refused; two commits of 200 KB growth are refused;
- a copy under a new path, a 900,000-byte file pushed over, and the big file made a symlink are refused, each in its own words;
- twins are refused as `names`, the 3 MB one sorting first or last;
- a 4 MB file edited a line at a time is refused at the blobs' cap, its versions' listed sizes summed; 60 versions of `db/test-live.ts`, each grown by the whole bound, fit in `BLOBS_CAP` (arithmetic); a run's call, with no cap passed, refuses blobs past `BLOBS_CAP` (300 new files a stub git lists at 990,000 bytes each); a cap of NaN, Infinity or 0 is refused;
- the base's tree, and the tree of the commit a branch started from when that is not the base, are each named as such when past their listing cap;
- a whole run, its worker editing one line of a 1.2 MB file of the base, passes the bounds, the review and the gate, the edit in its diff: the ticket's failure, end to end.

The earlier cases' expected words follow the new ones, and two cases flip: a commit that edits the base's big file, as text and no bigger, is now within the bounds, as is one changing only its mode. `live-check.ts` holds the hand-back's words for `file` and `names`.

**Measured after.** Review passes' run-it reviewers, on the dogfood Mac:
- across 29 odd branch shapes (paths holding a tab, a newline, quotes, overlong or surrogate UTF-8; 4,000-byte and 1,000-deep paths; a file turned into a directory; reverts; a first commit whose parent isn't the base), every blob the gate read was one `sizeProblem` had counted;
- a branch of 66 versions of `db/test-live.ts`, 245 MiB, just under every cap, took `sizeProblem` 5.5 s and the gate 5.3 s, 164 MB at peak;
- before the twin fix, a branch of 9,900 hidden blobs passed the bounds in 14 s, on main too, and kept the gate reading 2.9 GB for 164 s;
- 17 whole runs on a 1.2 MB base file, resumes that grew it past the bound, deleted and re-added it, or added a new 1.1 MB file among them, each ended as the rule says: a resume over the bounds not taken, the pre-resume commit gated.

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | Each edit of a big file counts whole toward the 64 MiB blobs' cap, so a worker committing each step to `db/test-live.ts` was refused on its 19th commit, after it had spent: the ticket's failure moved to another bound | cold-read | `BLOBS_CAP` 256 MiB, about 70 versions |
| 1 | A branch entry that isn't a regular file was refused as "no file over 1000000 bytes at that path on the base", untrue when the base holds one | cold-read, run-it | a case of its own, naming the mode |
| 1 | Two paths whose bytes aren't UTF-8 read as one name, so a new big file could take the allowance of the base's | run-it | no allowance at a path holding U+FFFD |
| 1 | `BOUND_WORDS.file` read as if the base held the commit | cold-read | reworded |
| 2 | Twin paths hid a blob from `sizeProblem`: a branch of 9,900 hidden blobs passed the bounds and kept the gate reading 2.9 GB; pass 1's rule worked only when the twin sorted last | cold-read, run-it | `parseTree` answers `twins`, refused as the bound `names`; the gate reads no blob at a path its path check failed |
| 2 | A blobs' cap of NaN or Infinity switched the bound off | run-it | refused as the caller's |
| 2 | `BOUND_WORDS.file` read as "not (A or B)" and left out non-regular files; a non-regular entry's refusal named no base size | cold-read | each case named; the base's size added |
| 3 | Twins across trees: a commit deleting the base's `big\xff.ts` and adding `big\xfe.ts` took the base file's allowance, passing the bounds into a review the gate then failed | cold-read, run-it | pass 1's rule back: a path holding U+FFFD takes no allowance |
| 3 | The base's tree, refused, was named "the commit the branch started from", untrue when that commit isn't the base | cold-read | named as the base's |
| 4 | `BOUND_WORDS.file` left out the path case; its refusal called a path holding a real U+FFFD not UTF-8; a base symlink over 1 MB read as "no file" there | cold-read, run-it | the case named; "holding U+FFFD"; "no regular file" |

**Tidied while the files were open.** Comments and docblocks rewrapped to their files' width and made exact (a regular file; sizes named, not both always), two dead `null`s, the gate's NUL read moved into its branch, and the per-file-cap tests' helpers shared.

**Not taken.**
- The ticket's optional warning in `--plan` and the dry run, for a ticket whose files the rule would refuse. Only a file a worker makes, or grows past its bound, is refused now, and a ticket's text can't foretell either.
- The pre-gate bound passes an edit of a binary file the base holds over 1 MB (main holds six PNGs that size under `docs/assets/agent-memory/`), which it refused before the review; the gate refuses it after. No worker run has edited one.
- `sizeProblem`'s cap argument kept public, not an internal function: the self-check needs it exported either way. One "regular file" predicate for the rule and the blob count: the rule asks what may be edited, the count what the gate reads, and git reads every mode as one of 100644, 100755, 120000 and 160000, where the two agree.

**Follow-ups.** SMD-4992: the gate's own costs no bound holds, older than this change (its case check is quadratic in a branch's names; deep paths cost it O(depth²) each). SMD-4995: the hand-back says nothing of a resume the bounds dropped.

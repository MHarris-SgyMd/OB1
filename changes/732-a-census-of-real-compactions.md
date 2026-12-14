# 732. A census of real compactions — a restored summary most often names another worktree's held work, and seldom a PR changed unseen: the spike's PR 1 (SMD-5185)

**What changed.**
- **`evals/compaction-census.ts`**, measuring before anything is built to restore context, as the spike asks. Its definitions were registered on SMD-5185 before any measured run, and the changes made while building were posted there before the first run too. It reads files only and prints counts, never a transcript's text:
  - **the inputs:** Claude Code's transcripts, `gh pr list --state all`, a claims dump with ended claims (what `db/claim-report.ts --from` reads), and optionally the `MEMORY.md` index;
  - **the references:** the PRs and claims a summary names, and for ownership the tickets;
  - **the times:** when each reference was last named, and last queried, before the summary; the restore; the window's end;
  - **five measures:** stale at restore, goes stale in the window, foreign at restore, the memory index, and a recall proxy;
  - **whose work:** a claim's label's worktree, read in each shape the labels take, or the session's own claim_work reply; a PR's branch, its creation or change by the session, or the session's claim on its ticket;
  - **a cut** that applies to entries as well as summaries, and a manifest of the transcripts' sizes (`--manifest`) that a rerun reads up to, so the census reads the same however long after; a summary copied into a second transcript counts once;
  - **a `--self-check` of 118 probes,** in CI as "Compaction census rules" and in `db/ci-parity.sh`.
- **`evals/README.md`**: the section, with the result and its caveats.

**Why.** On 2026-12-12 a session asked "what next" after a compaction offered another session's held work as its own options. SMD-5185 asks whether the brain should restore context, and how, and it measures first: which of the things a summary hands on go stale, and which belong to someone else.

**Held.**
- **The self-check:** 118 probes with hand-known answers, in CI.
- **The mutants:** 89 mutants of the mechanism, all caught.
- **Reproducing the run:** two runs with the same manifest gave byte-identical output.
- **The typecheck:** evals' `tsc` passes.

**Measured after** (416 summaries, 2026-09-11 to 2026-12-13):

| Measure | Count | Summaries with any |
|---|---|---|
| Foreign at restore | 133 of 1,043 tickets | 82 of 255 restored after claims began (32.2%) |
| … without the worktree behind the most | — | 75 of 255 (29.4%) |
| Stale at restore, from the last state query | PRs 40 of 742 | 35 of 416 (8.4%) |
| … on other sessions' work | PRs 9 | 9 of 416 (2.2%) |
| Goes stale in the window | PRs 40, claims 83 | 90 of 416 (21.6%) |
| … on other sessions' work | 13 PR changes, 3 claim changes | 15 of 416 (3.6%) |
| Memory index | 0 of 12 lines stale | — |

- **Naming is not observing.** As registered, measure 1 read a reference's last mention as its observation, and found 3 summaries stale. A summary's references were mentioned a median of 13 minutes before it, but last queried 2.6 hours before.
- **Whose work, not who acted.** Every merge runs under one account, so the 31 stale references on the session's own work could be unseen too. But for 29 of them a command of the session's named the PR near the change, so the low end is close. Of the 9 on other sessions' work, 5 references were created and merged in another worktree; 4 have no origin in the frame.
- **Measure 4, as first built, flagged 6 lines** by a frontmatter stamp that edits don't move. Dated by when each file last changed, it flags none, which matches two hand reads.
- **The incident was ownership, not staleness.** The held work it offered was described truly, but as options for the wrong session.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The label reader missed a third of real claim labels (`tool@host NAME …`, `(NAME)`, a folder path), so changes on other sessions' work read 36 summaries where they are 15 | cold-read, run-it | `worktreeOfLabel` reads each shape; 58 of 399 labels name no worktree, against 132 |
| 1 | `(worktree folder X)` read as worktree `folder`, foreign even to the session holding it | cold-read | `worktree folder X` and `worktree path …/X` read X |
| 1 | A session's claim for a worktree it then made read as another's | cold-read | `ownClaim`: the label's worktree, or the transcript's own claim_work reply |
| 1 | One summary, copied into a second transcript, was counted twice | run-it | summaries de-duplicated by uuid |
| 1 | One worktree's seven long-lived claims could carry the foreign share | run-it | the worktree behind the most is reported; without it, 75 of 255 |
| 2 | Measure 1 read naming a PR as observing its state | cold-read | a strict row from state queries, its own split, and the gap from T_o to the summary |
| 2 | Measure 4 dated a file by its frontmatter stamp, which edits don't move | cold-read, run-it | `modifiedOfFile` takes the later of the stamp and the mtime: 0 of 12 |
| 2 | File order isn't time order: a restore read 50 s before its summary in 281 of 417 | run-it | latest times kept; a restore never before its summary, T_o never after it |
| 2 | A summary straight after another left the first unrestored; input edge cases mishandled | cold-read | each handled, with a probe where it isn't input plumbing |
| 3 | The strict row credited a PR only where the answer named it, and skipped empty answers, so a session's own merges and checks read as stale | cold-read, run-it, mutant | a query's PR arguments count, an empty answer included; a PR the session created or changed is its own |
| 3 | Query patterns took Linear's issue text and mixed commands as PR reads, and missed `gh -R`, `git --no-pager`, `git show` | cold-read | `queryKind`: a gh or git read standing alone, or a claim tool, each crediting its own kind |
| 3 | Measure 1's own/other split asked at the restore, after the claim was released at the merge | cold-read | asked at the observation and just before the change |
| 4 | A merge in a compound command (beside `echo`) or by a merge script was never observed, so 50 of the session's own references read as stale | run-it | `prsActedOn` reads merges anywhere in a command and merge scripts; quiet segments don't stop a query |
| 4 | A git log's commit message mentioning `#N`, and a failed read, counted as observing the PR | cold-read | git reads credit merge-commit lines only; a failed answer credits nothing |
| 4 | release_claim's reply, of claim_work's shape, made a claim the session's own | cold-read | only a claim_work call's reply counts |
| 5 | `gh pr merge` with no number, which merges the branch's PR, was never read as the session's act | cold-read | `branchPrVerbs`: the PR of the entry's git branch |
| 5 | An error-like line anywhere in a good answer voided it as an observation | cold-read | the answer's first line, or Claude Code's is_error |
| 5 | Entries stamped before the cut were written after it, so a rerun the same afternoon moved three references | run-it | `--manifest`: each transcript read up to its recorded size |
| 5 | A memory copy without file times read every line current; a dump without ended claims passed silently; `--projects` took a sibling checkout | cold-read | files dated after `--now` reported; a warning when no claim has been released; the checkout and its worktrees only |
| 5 | The counts the docs cited for file order, unlabelled claims and own-work commands came from separate scripts | cold-read | the census prints each |

**Tidied while the files were open.** After the fifth pass, one tidy read: review-pass asides left the code's comments for the commits, stale docblocks say what the code does, a name that shadowed another renamed, a value computed twice computed once, two self-check helpers merged, and one printed error describes the narrowed frame. The self-check's output, a census run on the same manifest and the mutants' verdicts are unchanged.

**Follow-ups.** SMD-5193 (record the worktree and branch on a claim), SMD-5194 (link claims, branches, PRs, tickets and sessions as a synchronous projection), SMD-5195 (the same links as a Postgres projection against an async graph store, measured).

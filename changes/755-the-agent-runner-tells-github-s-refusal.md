# 755. The agent runner tells GitHub's refusal of a workflow change `main` made since the run's base apart from its other push refusals (SMD-5306)

PR 1 of SMD-5306.

**What changed.**

- **`github.ts`.** `pushOutcome` marks a push `workflow` when GitHub's reason starts with `[remote rejected] (refusing to allow a GitHub App to create or update workflow` (`WORKFLOW_REFUSAL`). These are the words the SMD-5097 run's push got on 2026-12-14. Such a refusal is final, and it is read before the test for a passing error, since the file it names could hold a passing error's words (`pr-timeout.yml`). The same words after git's own `[rejected]`, or later in GitHub's reason, do not set the mark.
- **`publish.ts`.** `PublishResult` has a `workflow` field. It is true only when the client marks a final push refusal.
- **`live.ts`, `reconcile.ts` and `record.ts`.** The run record's `stop` carries `workflow: true`. The live run's settle writes it, and so does step 0's settle of a retried publish. `stopWords` gives such a stop words of its own: "GitHub refused the push: `main` changed a workflow file since the run's base, which the runner's App may not write. A person can publish the branch with `main` merged in." The hand-back comment, the release reason and the live-run line use these words. A comment that step 0 owes is rebuilt from the record's mark with the same words.
- **`report.ts`.** The run report says "its publish stopped at push: GitHub refused a workflow change `main` made since the run's base", and counts the run with the other publish stops.
- **Docs.** In `docs/agent-runner.md`, step 9 gains a bullet on this refusal, and decision 13's reasons say that GitHub reads a new branch against `main` as it is now. The runner's README says the same where it describes the push.
- **Tidied while the files were open.** After two review passes, `stopWords`' docblock names the mark it now reads. `pushBranch`'s docblock gives the mark a sentence of its own. Three comments this PR added are rewrapped to their files' 120 columns. No code changed.

**Why.** On 2026-12-14 the SMD-5097 run passed its gate, but its push was refused at 18:10. Main had merged OB1 PR 1083 at 17:59, after the run's base, and that PR changed `brain-checks.yml` and `release.yml`. GitHub read the new branch against today's `main`, where the branch seemed to undo those changes, and the App holds no `workflows` permission. The hand-back said only "the push was refused (by GitHub, or by the runner's own checks)". Nothing said the cause was `main` and not the branch, or that the work could still be published.

**Held.**

- The scripts typecheck passes.
- `github-check`, `publish-check`, `live-check`, `reconcile-check` and `report-check` pass. New rows:
  - GitHub's exact words are marked, including for three workflow names that hold a passing error's words. Four near misses are not marked: a ruleset's refusal, git's `[rejected]`, a passing error, and the words later in the reason.
  - A marked final push carries the mark through `publish`. A push left to retry is never marked.
  - A live run's record, comment, release reason and line all say it. The words keep to the 200 characters every stop's words keep to.
  - A comment owed from a marked record says it, and one from an unmarked record does not.
  - Step 0's retry refused this way marks its stop and says it in its comment, note and release reason.
  - The run report's words.
- With the passing error read before the workflow refusal again (main's order before review pass 1), all three rows for those file names fail.
- Eight mutants, each removing one piece, fail their self-checks: the mark in `pushOutcome`, in `publish`, in the live run's settle, in step 0's `stopOf` and in `commentFor`; the words in `stopWords`, in step 0's release reason and in the report. The release-reason mutant survived the first set of rows, so the step-0 row now reads the release too.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `pushOutcome` tested GitHub's reason for a passing error's words before the workflow refusal, and the reason names the workflow file, which is free text: a refusal naming `pr-timeout.yml` read as passing, so it was retried to the cap and never said as `main`'s workflow change. | cold-read | The workflow refusal is read first; three rows with such file names. |

**Not taken.**

- **The fix** is PR 2. Before the push, it fetches GitHub's `main` into the bare repository and compares its `.github/workflows` tree with the branch's. Where they differ, it rebases the run's commits onto `main` with `git merge-tree --write-tree` and `git commit-tree`, the bot as committer. It runs the gate and the container suites on the result and publishes that. A conflict hands the ticket back, saying so. `git replay` was not chosen: git 2.54 still marks it experimental, and its output changed between versions.

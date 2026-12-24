# 785. The agent runner's rework reads — the dry run shows which published ticket a round would take, ahead of the agent-ready one (SMD-5325)

PR 2 of SMD-5325. PR 1's record has the rule; the design is SMD-5324's record and `docs/agent-runner.md`, "Responding to review".

**What changed.**
- **`facts.ts`:** The rework board is read with `BOARD_QUERY` itself under the `agent-rework` label, every open state (review pass 5; it had been a copy reading started tickets only). `readBoard` also answers the initiative's id, which the rework board reads by. `readReworkBoard` finds the `agent-rework` label by name, the team's or the workspace's (`REWORK_LABEL_QUERY`). None of the name, or more than one, answers one note and no tickets; any other read that fails throws.
- **`rework-reads.ts`**, new:
  - `readPublished`: the records `classify` calls published. Each is mapped by `publishedRun`:
    - the pushed head is the record's `head`;
    - `tokenKept` is claims.ts `tokenState`'s `file`, and `tokenOdd` its `odd`;
    - `ciFailed` is a non-empty `ci.failed` (a list of run names) on the record's own `head`;
    - `relabelOwed` is an owed `label` step;
    - `rounds` and `lastReadAt` are 0 and null until SMD-5327 writes them.

    A record that can't be read, or whose `outcome`, `head`, `ci` or owed steps aren't of the runner's shape, holds its own ticket when its `ticket` reads as text, and every ticket when it doesn't.
  - `prOpen` comes from github.ts `prReads().pr`, on the read token, only for a neighbour's run whose live claim is the runner's, the one place rework.ts reads it; otherwise null.
  - `readFeedback`: one GraphQL query a PR (`FEEDBACK_QUERY`), POSTed with the read token. `mapFeedback` gives a line comment its review's state and `submittedAt`, and drops hidden comments, a hidden review's line comments, and line comments in resolved threads (`reviewThreads`). A hidden review is kept, marked `hidden`: its verdict counts, as step 0's read counts it, and its body is no feedback. Any `hasNextPage` makes the PR incomplete, except in a hidden review's line comments. No token, a status but 200, GraphQL errors, or another shape answer `unread`, in a few words that quote nothing of GitHub's.
  - `reworkRulesOf` names the App by its `<slug>[bot]` alone; the feedback read asks each author's `__typename` and gives a Bot's login its `[bot]`, as REST names it. `runnerHolderOf` finds the runner's holder from a published run's own claim.
  - `readRework` reuses the selection's work facts. It reads claims, branch PRs and open PRs only where the selection didn't. The rule runs once to learn which PRs' feedback it reaches, again for which neighbours, then on the answers. So GitHub's GraphQL API is asked only for a ticket the rule reaches.
- **`precheck.ts`:** `branchLookups`, split out of `readWorkFacts` unchanged, so the rework reads look up branches the same way.
- **`rework.ts`:** `reworkFirstReasons`, split out of `reworkReasons`: the checks before any read, which `readRework` runs first so a ticket they hold has none of its work read.
- **`rework.ts`, the worktree rule:** no worktree is the run's own. Any worktree in the main checkout on the run's branch holds the ticket and is named in the reason; PR 1's clean check (`worktreeClean`) is gone, and no git runs for rework (the maintainer's rule, review pass 4).
- **`rework.ts`, feedback:** `FeedbackItem.hidden`; `feedbackFor` counts a hidden review's verdict and takes none of its text.
- **`dry-run.ts`:**
  - `DryRun.rework`, read only when `Deps.rework` names the state and runner directories. `main` gives them; the tick doesn't.
  - A rework read that fails is one note, and the selection's verdicts stand.
  - `render` prints the rework section first: rounds not built yet (SMD-5327), each ticket `take` or `skip` with its reasons, its PR, its feedback counted, and when one is taken, that it comes ahead of the `agent-ready` ticket.
  - `--json` carries `rework`.
- **Docs:** the README's "The dry run" and token line; `docs/agent-runner.md`'s "Responding to review" and Cuts 5a. `lastEditedAt` was confirmed on `IssueComment`, `PullRequestReview` and `PullRequestReviewComment` by introspection on 2026-12-15, and `FEEDBACK_QUERY` ran clean against three of this repo's PRs.

**Why.** PR 1 built the rule on fixtures; this gives it the board, the records and GitHub, so the dry run shows what a round would take before SMD-5327 builds one.

**Held.**
- `dry-run.ts --self-check` gains 66 cases, 244 to 310: the query hashes, the label-missing note, the records' mapping, the GraphQL mapping and its failures, the worktree rule, the rules, and the render.
- `rework-check.ts` has 106 cases, from PR 1's 103: three of PR 1's clean-worktree cases went with the clean check and a fourth became the worktree rule's; one holds a hidden review's verdict, one a deleted account's review, two the checks before the feedback read, and two the run's branch pushed over and a token that can't be read.
- The ticket's last Verify item, shown in the dry run: a fixture ticket with the label and the maintainer's feedback is taken, ahead of an `agent-ready` ticket of higher priority.
- A run with and without the rework reads gives the tick the same selection.
- `tick-check.ts` gains two cases. `candidatesOf` ignores a rework take, and a tick with a rework ticket on the board reads no rework board and no feedback.
- Twenty-five mutants were each killed at the build, fourteen at review pass 1, six at review pass 2, four at review pass 3, four at review pass 4, three at review pass 5, two at review pass 6, two at review pass 7, and five at review pass 8. The worktree mutants of passes 1 to 3 went with the code they mutated. One (`classify` dropped for "has a PR") first survived, and its fixture now holds a published run that step 0 settled.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | `git status` in a worktree honours its fsmonitor hook and clean filters, so the read could run what a person's config names | cold-read | The `filter.` keys are read first (any holds the ticket); status runs with `STATUS_SAFE` and no submodules |
| 1 | Every published run's PR was read for `prOpen`, though only the neighbour exemption reads it | cold-read | Read only for a neighbour whose live claim is the runner's, after the neighbours read |
| 1 | A comment the maintainer hid, or a line comment in a resolved thread, still counted as feedback | cold-read | `isMinimized` and `reviewThreads` in the query; both are withdrawn |
| 1 | A record whose `outcome` or `head` had another shape was read as the runner's | cold-read | Both must be null or text, else unreadable |
| 1 | A CI failure recorded on an earlier head counted for the one the runner pushed | cold-read | `ciFailed` needs `ci.head` to be the record's `head` |
| 1 | The rework board asked Linear for the initiative a second time | cold-read | `readBoard` answers its id; `readReworkBoard` takes it |
| 2 | A clean Claude Code worktree read as changed: the runner's git reads no global ignore, so the session files showed as untracked | cold-read | Both patterns in the root `.gitignore`; a real repository read with the runner's git holds it |
| 2 | Claims, branch PRs, open PRs and `git status` were read for every rework ticket, those held by their board state too | cold-read | `reworkFirstReasons` runs first; only a ticket that passes has its work read |
| 2 | A record with `ci: null` or a null owed step threw in `publishedRun` | cold-read | `ci` and each owed step are shape-checked; such a record is unreadable |
| 2 | A workspace `agent-rework` label, which the board's query matches by name, was not found | cold-read | `REWORK_LABEL_QUERY` reads the name at any level; the team's or the workspace's counts |
| 3 | A review the maintainer hid still counted as feedback, its line comments too | cold-read | `isMinimized` on reviews; a hidden review is withdrawn with its line comments |
| 3 | A worktree's own config (`status.showUntrackedFiles=no`, `core.excludesFile`) could hide a new file, so it read clean | cold-read | `core.excludesFile=` in `STATUS_SAFE` and `--untracked-files=normal`; a real repository holds it |
| 4 | The clean check (`git status` with the safeguards of passes 1 to 3, and pass 2's `.gitignore` lines) was more machinery than the rule needs | cold-read | Replaced by the maintainer's rule: any worktree on the run's branch holds the ticket; no git runs, the `.gitignore` lines reverted |
| 4 | A hidden review's verdict was dropped with it, where step 0's REST read still counts it | cold-read | Kept, marked `hidden`: its verdict counts, its body is no feedback |
| 4 | A failed read of the extra ids' claims made the candidates' own claims unreadable too | cold-read | A candidate's claims come from the selection's read |
| 5 | A neighbour's PR state was read where `runnersOwn` never uses it: two published runs, or its token gone | cold-read | Read only for one published run with its token kept |
| 5 | The rework board read only started tickets, so one labelled in Todo or Backlog went unsaid | cold-read | `BOARD_QUERY` itself, every open state; such a ticket shows as skip for its state |
| 5 | A torn record held every rework ticket, though it named its own | cold-read | It holds its own ticket (`held`); only a record with no readable ticket holds all |
| 5 | Merging main made dry-run.ts throw at load: rework-reads.ts's import of reconcile.ts closed a cycle through report.ts, which now reads dry-run.ts's START_FLAGS as it loads | run-it | `isPublished` in rework-reads.ts, held to `classify` by reconcile-check.ts |
| 6 | A review by a deleted account (GraphQL's null author) counted as a reviewer's verdict, where step 0's REST read skips one with no user | cold-read | `feedbackFor` skips a review whose author is empty |
| 6 | No case ran `main` through to a rework verdict, so dropping its `rework` deps went unseen | cold-read | A whole-of-main case reads a published record under the state directory and prints the rework section's take |
| 7 | The feedback read came before the claim, branch and worktree checks, so a ticket they hold still cost a GraphQL call | cold-read | Those checks run first, the run's branch counted its own at the commit the runner last pushed; the head check stays after the read |
| 7 | A published record with no head was blamed on someone's push to an empty commit | cold-read | `reworkFirstReasons` holds it, saying the record names no pushed head |
| 8 | The run's own branch at another commit was said as a branch with a PR open | cold-read | Said as someone's push, and left out of the work checks; other branches and worktrees count as before |
| 8 | A token path there but not a file was said as a token no longer kept | cold-read | `readPublished` keeps `tokenState`'s three answers; `tokenOdd` says the token can't be read |
| 8 | A user whose login was the App's slug was taken for the App, since GraphQL drops a Bot's `[bot]` | cold-read | `__typename` on every author; a Bot's login gets `[bot]`; `botLogins` is `<slug>[bot]` alone |
| 8 | A hidden review's line comments paging past the read made the PR incomplete | cold-read | Only a review that isn't hidden counts toward `complete` |

**Tidied while the files were open.** Comments eight passes left stale or stacked, the record's and the README's words for the rule as it now stands (a rework-check count corrected), dead code (`Io.stateDir`, which no caller set, an unread parameter, a one-element loop) and fixture reads done once.

**Not taken.**
- **The tick reading rework.** It would spend GitHub's GraphQL limit every tick for verdicts no tick takes; SMD-5327 decides how the tick reads them.
- **Prefetching every PR's feedback.** It would read GitHub for tickets the rule holds before feedback, which PR 1's review pass 1 removed.

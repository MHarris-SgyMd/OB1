# 685. MAINTAINING.md says when ci-parity is worth running — a draft pull request's Brain Checks runs the suites, and a local run is for reproducing a CI failure (SMD-5058)

**What changed.** `MAINTAINING.md`, "Checking CI": the sentence "Use it before pushing." is gone. A new paragraph says when to run ci-parity:
- **Before a work-in-progress push:** the suites for the folders the change touches, or nothing.
- **Before asking for review or a merge:** push, open the pull request as a draft, and read Brain Checks for the commit you pushed.
- **Locally:** to reproduce or debug a CI failure, or before review when you would rather not open a draft yet.
- **Before a local run:** read the load (`uptime`) and look for another session's run (`pgrep -fl ci-parity.sh`), until SMD-4712's lock does that.

**Why.** Sessions read "Use it before pushing" literally and ran a full ci-parity before every push, after every merge of main and often after every review pass. Most of those runs bought nothing:
- A push with no pull request runs no CI. `brain-checks.yml` runs on a push to `main`, on a pull request and by hand.
- On a pull request, Brain Checks runs each row of ci-parity's (check 35 holds the two together) unless the change cannot affect it (SMD-2435). Each job has a runner of its own, and the repo is public, so its minutes cost nothing.
- One local run holds a load average of about 14 on the maintainer's 18 cores. Overlapping runs reach 25 to 54, and about thirty open flake tickets name a timing row that failed under such load (SMD-4712).

The rule came from SMD-3476, where suites picked by hand missed three CI failures that a full run caught. A draft pull request's Brain Checks runs every suite the change can affect, so it doesn't rest on a hand-picked set either. The maintainer decided the change on 2026-12-10.

**Held.** No check reads the guidance. `git grep -n 'ci-parity'` shows no other instruction to run it before every push. `docs/ci-parity-coverage.md` says it "runs before every push", but that page is SMD-4984's record of 2026-12-09 and describes the practice on that date, so it is left as written. The agent runner doesn't run ci-parity (`docs/agent-runner.md`, decision 9).

**Tidied while the files were open.** A sentence that said one thing twice, a "that commit" with nothing before it to point to, and the `pgrep` bullet split in two sentences.

**Not taken.** This doesn't replace SMD-4712's lock. It cuts how many runs share the Mac; the lock still keeps the remaining runs from overlapping.

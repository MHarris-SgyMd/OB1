# OB1 Agent Instructions

## Parallel Agent Worktrees

When multiple AI agents or assistant chats work on this repo, do not put them in the same checkout.

### Setup pattern

- Treat the main repo checkout as the canonical repo for pulling, inspection, and creating worktrees.
- Create one Git worktree per active agent, task, or PR-sized workstream.
- Give each worktree a descriptive folder name and a matching branch name.
- Start every agent task by naming the exact absolute worktree path it owns.
- The assigned worktree path is the boundary. The chat is not the boundary.

### Agent assignment template

Start each parallel-agent task with:

```text
Repository worktree:
/ABSOLUTE/PATH/TO/PROJECT-WORKTREE

Branch:
codex/SHORT-TASK-NAME

Task:
DESCRIBE THE EXACT WORK.
```

### Rules

- Do not switch branches in the canonical repo while another agent may be working.
- Do not edit sibling worktrees unless explicitly asked.
- Before staging or committing, run `git status --short` and stage only files that belong to the current task.
- If `main` or another branch changed underneath the worktree, pause before merging or rebasing unless the task explicitly says to finish the PR end to end.
- After a branch is merged and the worktree is clean, release its claims ("Claim your work", step 6), then remove the finished worktree with `git worktree remove /ABSOLUTE/PATH/TO/PROJECT-WORKTREE`.

### Claim your work

Every brain records who holds which work, so two agents never build one change (SMD-3596). Claim only through a connector named `open-brain` whose `brain_info` says the stable tier; with any other brain, skip these steps and say so. **Read `docs/work-claims.md` on any refusal code, marker file or reply these steps don't cover, and when `open-brain` has no claim tools:** each has its own section there, as do splitting a ticket, subagents, the agent runner and keys.

1. **Before recommending or starting work,** find the ticket's work: `git fetch`, `git worktree list`, the branches carrying its id, and its open PRs (`gh pr list --search <ticket id> --state open`). Then call `list_claims` with `ticket` and `include_ended: true`, paging while `truncated`. A claim whose id is in your `.work-claims/` is yours. Leave a live claim's work alone, naming its label, holder and lease end; but one whose PR merged or closed, or whose ticket is closed, is stale: tell the user. A released claim is history. A lapsed claim is free once its PR merged or closed. One that hasn't, an unmerged branch or an open PR may be work paused elsewhere: tell the user before starting. A result's `claimed` label is a prompt, not the check. If you can't read Linear or GitHub, ask the user.
2. **Before you create the branch,** call `claim_work` with `ticket`, `piece` for one PR of several, `lease_seconds: 86400`, and a `label` naming your tool, machine and branch. Then create the worktree and branch, and move the ticket to In Progress. Handing work to a subagent, name the claim id in its task: `.work-claims/` isn't copied to a new worktree. A subagent never renews, releases or stamps its caller's claim.
3. **Keep the token** in `.work-claims/<claim id>.json` at the worktree's root (mode 600; the directory mode 700, with a `.gitignore` of `*`), as `{"id", "token", "ticket", "piece", "lease_seconds", "server": "open-brain"}`, and nowhere else. While it is there, don't run `git stash -a`, `git clean -x` or `-X`, or `git worktree remove`.
4. **Renew** with `renew_claim` (the id, the token and the file's `lease_seconds`) at each commit, before each push, after each long test run, and on each resume or compaction. On resume, first release a claim whose PR merged (step 6). Before renewing, look beside the token file: a `<claim id>.ended.json` or `.blocked.json` means don't renew. A reply saying the claim had lapsed, or naming another claim, means stop and read the reference. Claude Code's session hook renews too, as a backstop.
5. **When you open the PR, or hand over the command that opens it,** set `"lease_seconds": 604800` in the token file and renew. When you hand back and the next move is the maintainer's, call `set_claim_waiting` with the id, the token, `state: "maintainer"`, a `note` saying what is asked, and for a stacked PR `behind_piece` or `behind_ticket`; not while your own test run or CI is still going. The session hook stamps `work` at each prompt where the worktree holds one claim. With several claims, or no such hook, stamp `work` yourself when you take one up.
6. **Release** at merge or abandon. Renew before asking for the merge. After it, call `release_claim` with the id, the token and a `reason` (the merged PR, or why the work was dropped); once it lands, delete the token file and any marker with `rm -f`. `already_released` after board-sync closed the ticket means the release is done.
7. **If you lose the token,** wait for the lease to lapse and claim again (`lease_seconds: 604800` if its PR is open), or ask the user to release it with the operator key.

**Keys.** A claim belongs to the key that made it. Don't change keys yourself: tell the user, and point them to the reference's "Keys".

### Quick checks

- If another chat suddenly changed branches, both chats were probably in the same working directory.
- If `git worktree add` says a branch is already checked out, create a new branch name or remove the old clean worktree.
- If cleanup fails, inspect `git status --short` and preserve uncommitted work.

## Required Step: Update Linear

- For feature work tied to a Linear issue, update Linear at the start of the work, at meaningful checkpoints, and before handing back to the user.
- Use the parent issue as the living implementation log and keep child issues aligned with the files and behavior being changed.
- For the OB1 Agent Memory / OpenClaw launch work, the parent issue is `NAT-833`. Record architecture notes, implementation milestones, blockers, and verification results there.
- Do not wait until the end to document decisions. If a decision changes schema, API contract, trust policy, user-facing workflow, or publishing path, capture it in Linear while it is still fresh.

## Agent Memory Product Guardrails

- Keep `OB1 Agent Memory` runtime-neutral. OpenClaw is the flagship launch runtime, not the product boundary.
- Treat inferred or generated memory as evidence by default. Instruction-grade memory requires human confirmation or trusted import.
- Avoid raw transcript, model reasoning trace, secret, and large-code-block storage by default.
- Avoid profanity in all content. Keep docs, examples, seed data, UI copy, prompts, walkthroughs, and generated assets clean and professional.
- Prefer diagram-first documentation for this work: diagram, short explanation, copy-paste setup, then deeper reference.

## Tracker and repository hygiene

Standing practice (Jonathan, 2026-08-30): the ticket board and the branch list must describe reality, so nobody starts a work session by cleaning up.

- At the end of every substantial working session — and always before marking a carrier issue `Done` — audit the project's open Linear issues against what actually shipped.
- Close as `Done` any issue whose deliverable now objectively exists, with a one-line evidence comment naming the merged pull request or the artifact.
- Cancel any issue whose subject was cut or superseded by a recorded decision, with a one-line comment naming that decision. When a parent's children split between delivered and superseded, say which went where in one parent comment.
- An issue that is merely old is not stale; an issue that no longer describes work anyone intends is. When ownership of a lane is unclear, leave the lane and flag it to its owner instead of judging it.
- Delete merged branches, local and remote, after every merge (`git push origin --delete BRANCH`, then `git remote prune origin`). Close superseded pull requests with a comment saying what replaced them.
- Keep large binaries out of git history: recordings, exports, and other heavy artifacts go to Agent Drop (or another owned store) with the link committed in their place.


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

Every brain records who holds which work, so two agents never build one change (SMD-3596). Claim only through a connector named `open-brain` whose `brain_info` says the stable tier (don't print the connector's config to check: it holds the key); with any other brain, skip the claim calls and say so, but still find the ticket's work (step 1). **Read `docs/work-claims.md` on any refusal code; on a marker file or a reply these steps don't cover; when `open-brain` has no `claim_work`; and before you split a ticket into several PRs.** It holds every case, with sections on subagents, the agent runner and keys.

1. **Before recommending or starting work,** find the ticket's work: `git fetch`, `git worktree list`, the branches carrying its id, and its open PRs (`gh pr list --search <ticket id> --state open`). Then call `list_claims` with `ticket` and `include_ended: true`, paging while `truncated`. A claim whose id is in your `.work-claims/`, or that your task names, is yours. Leave another live claim's work alone, naming its label, holder and lease end; but one whose PR merged or closed, or whose ticket is closed, is stale: tell the user. A released claim is history. A lapsed claim is free once its PR merged or closed. One whose PR hasn't, an unmerged branch or an open PR may be work paused elsewhere: tell the user before starting; if they say it is dead, they release it with the operator key, or you claim exactly its ticket and piece, which takes a lapsed claim over. Without `list_claims` (another brain, or none), an In Progress ticket with no branch or PR you can see is held all the same: ask. A result's `claimed` label is a prompt, not the check. If you can't read Linear or GitHub, ask the user.
2. **Before you create the branch,** call `claim_work` with `ticket`, `piece` for one PR of several (spelled as the ticket's plan or `list_claims` names it), `lease_seconds: 86400`, a `label` naming your tool, machine and branch, and the claim's place where you know it: `worktree` (the worktree's directory name, not a path) and `branch`, the ones you are about to create, and `session`, your session's id. Pass these by name even when your client's tool schema doesn't list them. Then create the worktree and branch, and move the ticket to In Progress. When you hand work to a subagent, name the claim id in its task: `.work-claims/` isn't copied to a new worktree. A subagent, and a session the agent runner started (its brief names the claim), works under that claim, never renews, releases or stamps it, and reports a marker to its caller.
3. **Keep the token** in `.work-claims/<claim id>.json` at the worktree's root (mode 600; the directory mode 700, with a `.gitignore` of `*`), as `{"id", "token", "ticket", "piece", "lease_seconds", "server": "open-brain"}`, and nowhere else. While it is there, don't run `git stash -a`, `git clean -x` or `-X`, or `git worktree remove`.
4. **Renew** with `renew_claim` (the id, the token, the file's `lease_seconds`, and `worktree`, the claim's own `branch` and, where you know it, `session` again, which keep the place current) at each commit, before each push, after each long test run, and on each resume or compaction. On resume, first release a claim whose PR merged (`gh pr view <branch> --json state`; step 6). Before each renewal, and again after it, look beside the token file: a `<claim id>.ended.json` or `.blocked.json` means don't renew. If you were away longer than the lease, or `list_claims` shows your claim lapsed, list the ticket's claims with `include_ended: true` before renewing (another claim made or renewed since your lease ran out: tell the user first), and run step 1's search again before you push. When a reply says an operator must act on a claim, don't renew it until the user says one has; meanwhile, at each renewal point, follow the reference's `CLAIM_UNATTRIBUTED`. A reply saying the claim had lapsed, or naming another claim, means stop and read the reference. Claude Code's session hook renews too, as a backstop.
5. **When you open the PR, or hand over the command that opens it,** set `"lease_seconds": 604800` in the token file and renew. When you hand back and the next move is the maintainer's, call `set_claim_waiting` with the id, the token, `state: "maintainer"`, a `note` saying what is asked, and for a stacked PR `behind_piece` or `behind_ticket`; not while your own test run or CI is still going, and skip it where the connector has no `set_claim_waiting`. The session hook stamps `work` at each prompt where the worktree holds one claim. With no such hook, stamp `work` yourself when you resume; with several claims, on the one you take up.
6. **Release** at merge or abandon. Renew before asking for the merge. After the merge or abandon, call `release_claim` with the id, the token and a `reason` (the merged PR, or why the work was dropped); once it lands, delete the token file and any marker with `rm -f`. `already_released` because board-sync closed the ticket after your work merged means the release is done.
7. **If you lose the token,** wait for the lease to lapse and claim again (`lease_seconds: 604800` if its PR is open), or ask the user to release it with the operator key.

**Keys.** A claim belongs to the key that made it, and sessions should hold an agent-kind key: a reply on your own claim showing `holderKind` `operator` or `null` means tell the user, once. Don't change keys yourself: point the user to the reference's "Keys".

### Quick checks

- If another chat suddenly changed branches, both chats were probably in the same working directory.
- If `git worktree add` says a branch is already checked out, create a new branch name or remove the old clean worktree.
- If cleanup fails, inspect `git status --short` and preserve uncommitted work.

## Required Step: Update Linear

- For feature work tied to a Linear issue, update Linear at the start of the work, at meaningful checkpoints, and before handing back to the user.
- Use the parent issue as the living implementation log and keep child issues aligned with the files and behavior being changed.
- For the OB1 Agent Memory / OpenClaw launch work, the parent issue is `NAT-833`. Record architecture notes, implementation milestones, blockers, and verification results there.
- Do not wait until the end to document decisions. If a decision changes schema, API contract, trust policy, user-facing workflow, or publishing path, capture it in Linear while it is still fresh.

## Record where a ticket's text came from

An agent decider approves a ticket for the agent runner only when the stable brain holds its text as trusted and, unless the maintainer vouched for it, an operator key has recorded it, the decider's own agent hasn't, and every ticket its records cite passes the same (SMD-5001, SMD-5605; `docs/agent-runner.md`, "Whose words a ticket holds"). A record by an agent key, a session's, keeps outside text from passing as trusted but never by itself lets one approve. So **when you file a Linear ticket, or edit its title or description (an appended update among edits), record what the text drew on** with the stable `open-brain` connector's `record_ticket_text`. With no `record_ticket_text` on that brain (one before migration 176), or none reachable, skip it and tell the user, once a session, which tickets' texts are unrecorded.

1. **When.** The save's own answer must hold exactly the text you meant (for an edit, the text you read plus your change); if it holds more, someone else edited meanwhile: record nothing and tell the user. After board-sync's next pass (about five minutes), record naming no hashes, so the brain reads its own copy, and check the reply's `text.linearUpdatedAt` is the `updatedAt` your save answered; else withdraw the record (`withdraw_ticket_text`, by its id) and tell the user. Hashes (`title_sha256`, `description_sha256`) are for a writer holding the exact text Linear stores: four lines, `printf '%s' "$(cat <<'OB1_TEXT_END'`, the text, `OB1_TEXT_END` and `)" | shasum -a 256` (the substitution drops the newline the heredoc adds), never the text in a quoted string, as it can hold commands.
2. **Sources**, each `{kind, ref}`, only what you drew on: `thought` (a thought's id), `commit` (the full 40-digit sha of a commit on `main`), `pr` (`owner/repo#12`, a pull request of this repo merged into `main` and opened under the maintainer's login, never a URL or a bare number), `ticket` (another ticket's key, never this one's). A `pr` covers its title, body and commits, a `ticket` its title and description: any comment, review or attachment on either, whoever wrote it, is `url`. Everything else is a source of its own kind, which is outside: words someone else wrote (another's PR or comment, the runner's own PRs, a GitHub issue, a web page) as `url`, with the link; a conversation, the maintainer's included, as `conversation`, with who and when (`the maintainer, 2026-12-21`). Never record a text citing nothing, save as the last paragraph says. `note` adds words and counts for nothing.
3. **Read the reply.** A record citing no source by a writer of `operator` kind is the maintainer's vouch: if you made one by mistake, withdraw it and tell the user. A `replaced` id means your record closed an earlier one of your key's on this text, perhaps the maintainer's vouch: tell the user. On a refusal: `PROVENANCE_UNATTRIBUTED`, retry only when `retryable`, else tell the user; `PROVENANCE_NO_BOARD_COPY` with `no_copy`, wait one pass, then tell the user; `REFUSED_PROVENANCE_INPUT` names the source to fix.
4. **An edit makes a new text.** Before you save, read `ticket_text_provenance` for the ticket (board-sync's copy: check its `linearUpdatedAt` is the issue's `updatedAt`). Unless that text's class is `trusted` by its records' sources (`by: "sources"`), cite `{kind: "prior_text", ref: <the ticket's key>}`, which is outside: an unrecorded, outside or vouched text doesn't become trusted by an edit. Cite every outside source of its open records (`thisText` true, `closedAt` null), whatever your change rewrote, and the other sources it still rests on. Neither the maintainer's vouch nor an operator key's record carries over: tell the user the new text needs one again.

Only the maintainer vouches for a text: a session records one citing nothing from an operator key only when the maintainer, in that session, having read the text as Linear now holds it, tells it to.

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


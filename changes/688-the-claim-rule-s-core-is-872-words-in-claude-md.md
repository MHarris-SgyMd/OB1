# 688. The claim rule's core is 872 words in CLAUDE.md and AGENTS.md, and the rest is a reference a session reads when the core sends it there, in PR 1 of two (SMD-5061)

**What changed.**
- **`CLAUDE.md` and `AGENTS.md`, "Claim your work":** the same short core in both files. It keeps steps 1 to 7 and what each step means, so the citations of a step number still hold. That includes migration 158's comment, which is hashed and can't be edited. One line sends a session to the reference on any refusal code, marker file or reply the core doesn't cover, when `open-brain` has no `claim_work`, and before it splits a ticket. Every other rule of the old text was sorted by what sets it off: a code, a marker or a reply went to the reference; a situation a session is in, with no reply to point it anywhere, stayed in the core.
- **`docs/work-claims.md`:** everything the section used to say, regrouped under these headings:
  - which brain to claim on, and steps 1 to 7 in full;
  - a section per reply code, under "Reply codes";
  - a lapse and its revival;
  - the two marker files, and the sequence after the user says carry on;
  - splitting a ticket, subagents, the agent runner and keys.

  CLAUDE.md's agent-runner paragraph moved here, so the two cores could be the same text.
- **Sections for codes the old text never covered:** `CLAIM_NOT_FOUND`, `CLAIM_LIMIT`, `REFUSED_CLAIM_INPUT`, `REFUSED_CLAIM_KEY`, `REFUSED_NOT_OPERATOR`, `REFUSED_CURSOR`, `already_released` (named before only for board-sync's release), and the two operator tools' `CLAIM_CAP_UNATTRIBUTED` and `RELEASE_HOLDER_UNATTRIBUTED`. Each says what the server's reply already says, in a session's terms.
- **`scripts/check-consistency.ts` check 62:** CLAUDE.md's and AGENTS.md's "Claim your work" sections must be the same text. Every code that a `…Code` type or an `Outcome<…, "…">` in `server-portable/core/claims.ts` names must have a heading in the reference holding that code alone. Self-checks probe each reader, and the check fails if `WORK_CLAIMED`, `CLAIM_UNATTRIBUTED` or `REFUSED_CURSOR` goes unread.
- **Citations:** those whose target left CLAUDE.md point at the reference: "Keys" in `deploy/README.md`, the session-capture hook's README, `scripts/agent-runner/README.md`, `scripts/agent-runner/setup.ts` and `db/backfill-open-items.ts`; the runner's reply cases and lapse in `scripts/agent-runner/claims.ts` and `docs/agent-runner.md`. `docs/agent-runner.md`'s decision 6 says where its amendment lives now.

**Why.** The section was 3,836 of CLAUDE.md's 5,108 words, and AGENTS.md carried a 3,696-word copy (the ticket's 3,839 and 3,699 counted the next heading). Every session loads it at start and again after each compaction, and about ten sessions were open at once on 2026-12-10. Most of the text covered replies a session rarely meets, and two copies were kept in step by hand. The maintainer chose the shape at the plan stage: one core in both files, held by a check; refusal replies that name the reference's section by code, in PR 2; two PRs.

**Held.**
- **Check 62.** A mutant that changed one word of AGENTS.md's core failed it, and so did one that renamed the `CLAIM_NOT_FOUND` heading. While it was being built, it also found the two operator codes, which the first draft of the reference lacked.
- **Nothing lost.** Each of the old section's 202 sentences was compared with the reference. 161 appear word for word. 39 differ only in bold, in a cross-reference renamed to a section, or because they now sit in the core. Two changed on purpose: step 6's "Either way the release is done" now holds only once your work merged, as `CLAIM_RELEASED` always said; and another brain's "skip the claim steps" now says step 1's search still runs, as the old step 1's "whatever tools you have" meant.
- **Unchanged suites.** `recipes/session-capture-hook/test-session-capture.mjs` (1286 passed), `scripts/agent-runner/probes.ts --self-check` (376) and `brief-check.ts --self-check` (47) pass, their test files untouched.
- **The runner's brief probe** passed on the new core, Claude Code 2.1.329: a worker session given the brief got past step 1 and edited the clone, in 13 turns for $0.15.

**Measured after.** CLAUDE.md is 2,144 words (from 5,108) and AGENTS.md 1,566 (from 4,390). The core is 872 words in each, heading included, over the ticket's "about 500": passes 1 and 2 found routine cases nothing would otherwise send a session to the reference for, pass 2 by sorting every rule by what sets it off, and pass 3 found what that sort had missed. The reference is 4,806 words, read only when the core sends a session there.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | The core sent a session to the reference only on a code, marker or reply. Routine cases that produce none of those lost their rule: no claim tools, stale and merged claims (step 1 then held both), the caller naming a subagent's claim, the week's lease for a handed-over PR command and a re-claim, and stamping `work` without the hook | cold-read | Those sentences are back in the core, and the pointer names a missing claim tool |
| 1 | Check 62's code reader skipped a union over several lines, a code with a digit, and a generic first argument to `Outcome` | cold-read | Reads all three; self-check probes for each; a one-line-only mutant fails it |
| 1 | Check 62 ended the core at a `#` line inside a fenced block, leaving the rest uncompared | cold-read | Fenced blocks are skipped; a probe, and a mutant without the skip fails it |
| 2 | More situations with no reply lost their rule: a subagent or runner session left its caller's claim alone; another brain skipped step 1's search; time away past the lease skipped the check before renewing and the search before pushing; an operator key went untold; a claim an operator must act on was renewed after a compaction; a split missed the piece's week lease | walkthrough | Every rule of the old text sorted by what sets it off; the situational ones are in the core, and splitting is a named trigger |
| 2 | The reference contradicted itself: `already_released` from board-sync was done with no condition, against `CLAIM_RELEASED`'s "after your work merged"; a refused stamp matched `CLAIM_NOT_YOURS`'s first bullet and skipped the renew | walkthrough | The condition is stated in both places; the stamp's bullet comes first |
| 2 | Check 62 found `### Claim your work` inside a `#### Claim your work` heading | cold-read | The heading is matched on a line of its own, with a probe |
| 3 | The pass-2 sort missed rules with no reply to point to them: don't print the connector's config while checking its tier; an In Progress ticket with no visible branch is held for a session without `list_claims`, other brains included; the lapse check when `list_claims` shows the claim lapsed; following `CLAIM_UNATTRIBUTED` at each renewal point while an operator must act, past a compaction | cold-read | Each is in the core |
| 3 | Pass 2's additions overreached or narrowed: `holderKind` fired on every reply, other holders' included; dead work lost the user's operator release; "take one up" left a hookless resume unstamped; a key without write scope never met the pointer | walkthrough | Own claim and once; the release restored; resume named; the pointer fires on a missing `claim_work` |
| 3 | Check 62's `Outcome` pattern missed a code beside a type name and a first argument nested two deep | cold-read | A bracket-balanced scan reads every code inside each `Outcome<…>`, with probes, and a mutant that runs past the close fails it |

**Tidied while the files were open.** Plainer wording in six of the core's sentences, cross-references that named the section they sat in, comments that still described pass 1's code reader, check 62's separator in the file's `// ──` form, comment lines rewrapped, and two record lines wrong against the files.

**Not taken.**
- No check caps the core's length.
- Citations of "CLAUDE.md step 4" in the agent runner's code comments and docs stay as written. The reference's step 4 holds that step, and its opening says where a lapse or refusal it names is handled.

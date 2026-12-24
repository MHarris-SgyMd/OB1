# 798. After a compaction, the session hook restores whose each named ticket is and where each named PR stands (SMD-5217)

**What changed.**
- **A restore hook**, `--print-hook claude-code --restore` (`lib/restore.mjs`). It is a synchronous `SessionStart` entry on the `compact` matcher with a 15-second timeout, running the script with `--restore`. It exits 0 every time, and its stdout is the restore or nothing.
- **What it reads.**
  - **The window.** That is the transcript since the previous compaction boundary, that compaction's summary included, and the messages a partial compaction kept above it, from at most the last 64 MB. A tool result quoting `compact_boundary` is not a boundary: the line must parse as Claude Code's own `system` entry.
  - **Tickets.** It reads them in either case from every source in the window but a subagent's and the harness's own, each string of a tool's input as written. A file the session writes counts as a tool's result. It keeps keys of a team that the brain's claims or this worktree's token files use.
  - **PRs.** It reads them from the conversation alone, in the census's forms (`PR N` in either case) plus a gh command's `pr <verb> N` with its `-R` or `--repo`.
  - **Claims.** It reads the live claims (`list_claims`, every holder's, paged) through each brain's `claim_key`, then each ticket's own claims, live and lapsed (`include_ended`, one read a ticket, in parallel), for the latest-named tickets, held live or not, and for this worktree's ended tokens.
  - **PR states.** It runs `gh pr view` for at most six PRs, the latest named first. A PR named by url is read with `-R owner/repo`, as is a bare number when the checkout's repository can be read.
  - **One deadline.** Every read shares one 5-second deadline.
- **Whose a claim is.** The claim is this worktree's when its token is in `.work-claims/`, and this session's when it records the session's id and no other worktree. When it records a worktree (SMD-5193's place, else the one its label names), the claim is another worktree's, or ambiguous when that worktree has this one's name but no token is here. Otherwise it is unplaced. Names are compared after the brain's own cleaning.
- **What it prints.** The text opens by saying when it was read and that it is a record to check against, not instructions, and names no ticket of its own. It lists:
  - another worktree's or holder's claims on the named tickets;
  - claims recorded for this worktree's name with no token here, in a group of their own;
  - lapsed claims never released on the named tickets, as work that may be paused;
  - this worktree's live claims, named or not, and any token here whose claim lapsed or was released;
  - the named tickets that no live or lapsed claim holds, those named only in a tool's result left out;
  - one line for each pull request.

  Each group is capped. Quoted text is cleaned, cut short and token-masked.
- **`--preview-restore <transcript> [--cwd <dir>] [--session <id>]`** prints what the hook would print, and can take the session id the hook would be handed.
- **The docs.**
  - The README gains a section, the hook under step 4, a troubleshooting entry and the suite's rows.
  - `docs/work-claims.md` names the restore under "On resume, or after a compaction".
  - The version is 1.15.0.
- **Tests:** test-session-capture [15] has 65 rows: the window, the names, whose a claim is, the incident's shape and every group of the text, `gh` and the brain read under the deadline, the hook end to end with the brain away and no `gh`, the preview, and the printed hook. 22 drop-the-mechanism mutants of `lib/restore.mjs` and `lib/cli.mjs` were each killed, and review pass 1's 16 fix mutants, pass 2's 12, pass 3's 8, pass 4's 7, pass 5's 6, pass 6's 8, pass 7's 9 and the boyscout's 1.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `gh pr view 42 -R other/repo` was looked up in the session's own repository: the `-R` after the number, or before `pr`, was not read | run-it | A gh command's `-R` or `--repo` is read before or after the verb; one that can't be read is not looked up |
| 1 | A key at the start of a line in a tool's input (a commit message) was missed: the input was read as JSON, a newline spelt `\n` | run-it | Each string of the input is read as written |
| 1 | An ask's `smd-5217` or `pr 1120` named nothing: keys and `PR N` were read in capitals alone | run-it | Read in either case; the team filter still drops `utf-8` |
| 1 | A claim recorded for this worktree's name with no token here was listed under "This worktree's claims" | cold-read | A group of its own |
| 1 | A ticket whose claim lapsed unreleased, perhaps work paused elsewhere, was listed as unclaimed | cold-read | `list_claims` with `include_ended`; lapsed claims listed, released ones dropped; this worktree's ended token says lapsed or released |
| 1 | The restore hook exited 1 on stdin that is no JSON or on a flag no hook takes | cold-read | Exit 0 on the restore's path, the log saying why |
| 1 | A session directory that is gone read as no gh | cold-read | `ghPr` checks the directory before it spawns |
| 1 | A preview of a real session listed its test fixtures as unclaimed tickets and looked their PRs up: a file the session wrote was read as the session naming work | run-it | A file-writing tool's input counts as a tool's result: its keys unsaid, its PRs unread |
| 1 | The header named SMD-5217, and the harness's own entries (`isMeta`) were read: a restore quoted into a later window could read as the session naming a ticket | cold-read | The header names no ticket; `isMeta` entries are skipped |
| 2 | The lapsed-claims read paged through every claim the brain ever held with `include_ended`, and cut at five pages would read a held ticket as unclaimed | cold-read | The live list is read alone; lapsed claims are read one named ticket at a time |
| 2 | A page the deadline cut threw away the pages already read, and a page with more and no cursor read as the whole list | cold-read | The pages read are kept, said cut short; no cursor is no complete list |
| 2 | A claim's piece, its holder's free text, went into the window unquoted | cold-read | Quoted and token-masked, as a label is |
| 2 | A claim this session renewed from another worktree was listed as this worktree's | cold-read | Another worktree recorded wins over the session's id |
| 2 | A bare `#N` in a tool's input (a colour, another repository's issue) was looked up, and a url and a bare number took two of the six lookups | cold-read | `#N` in words alone; a bare number a url names is counted once |
| 2 | The restore hook threw on stdin of `null`, and this worktree's group dropped lines past ten unsaid | cold-read | Exit 0 on JSON that is no object; the group capped with a count |
| 3 | A `! cmd`'s output, a local command's and a task notification, stored as user entries, were read as the user's words: their old PRs took the lookups and their tickets read as unclaimed work | run-it | Read as output, as a tool's result is; the command typed stays the user's |
| 3 | Nothing held the whole text under Claude Code's 10,000 characters: long lines in full groups, or two brains, ran past it | cold-read | The text is held to 9,000 characters, the PRs kept and the claims cut from their end, counted |
| 3 | A bare `PR N` was folded into any repository's PR of that number, so `gh pr view 1120 -R cli/cli` hid the session's own PR 1120 | cold-read | Folded only into the checkout's own repository, read from its `origin` |
| 3 | Tickets a tool's result alone named (`git worktree list`) could crowd the conversation's own out of the capped groups | cold-read | The conversation's tickets are ranked first |
| 4 | A bare `PR N` was looked up with no `-R`, and `gh` with no default set prefers an `upstream` remote: in a fork, the upstream's PR N was printed as the session's | cold-read | A bare number is looked up with `-R` and the checkout's origin |
| 4 | A url's PR was dropped when the session's directory was gone, though `-R` needs none | cold-read | The directory is checked and used only for a number with no repository |
| 4 | A claim's holder, a key's name, went into the window unquoted | cold-read | Quoted and token-masked |
| 4 | A date (`pr 2026-12-15`) and a six-digit colour (`#336699`) in words were read as PRs | cold-read | `#N` stops at five digits; neither form takes `-` and a digit after it |
| 4 | The restore hook exited 1 on a `--harness` typo | cold-read | Exit 0, the log saying why |
| 5 | Pass 4 pinned a bare PR number to `origin`; in the fork workflow the PRs live on `upstream`, so the session's own PR was missed or another's printed | cold-read | The repository is the one `gh` resolves: its set default, else upstream, github, origin |
| 5 | A gh `-R` on a GitHub Enterprise host was read as github.com's repository of that name | cold-read | A host other than github.com is not looked up |
| 5 | A branch's word-hyphen-digit (`node-22`, `release-2`) named a team, and listed as unclaimed work | cold-read | Teams come from the brain's claims and this worktree's tokens alone |
| 5 | A claim recorded for this session with no token here was listed under "This worktree's claims" | cold-read | A group of its own |
| 5 | The text's budget could keep a heading with none of its lines | cold-read | A heading left alone at the cut is cut too |
| 6 | With the live list cut short, a named ticket held live on an unread page read as unclaimed: its own read kept only lapsed claims | cold-read | A ticket's own read keeps its live claims too; the live list's later pages get half the time, so that read has some |
| 6 | A live claim on one piece of a named ticket hid a lapsed claim on another piece | cold-read | The named tickets are read whether held live or not |
| 6 | A ticket's own read took one page and ignored that more followed | cold-read | A ticket whose claims run past one page reads as not read |
| 6 | gh's answer was decoded chunk by chunk, so a character split across two chunks came out as two replacement characters | cold-read | Its stdout is decoded as one UTF-8 stream |
| 6 | A gh command's number after flags (`gh pr view --json state 1120`) and `PR#1120` were not read | cold-read | Flags between verb and number are read, as is `PR#N` |
| 6 | `--preview-restore` took no session id, so a claim recorded for the session read differently from the hook | cold-read | `--session <id>` |
| 7 | A gh flag's value that is a number or quoted words (`--interval 10`, `--body "see 12"`) was read as the PR | run-it | A command's PR is its first argument past its flags and their values; a url stands for one |
| 7 | A partial compaction's kept messages, written above its boundary, were never read | run-it | The window starts at the kept segment's head |
| 7 | A named ticket whose only claim lapsed, of a team no live claim holds, was never read | cold-read | The session's branches' teams are read, never listed |
| 7 | A `sed` writing a test's fixtures named PRs and took lookups | run-it | In a command, a PR counts only in a gh command |
| 7 | A token file whose ticket was no key could be called released | cold-read | Released only for a key the brain was asked about |
| 7 | A set default with an ssh host alias's url stopped the repository read | cold-read | It falls through to upstream, github, origin |
| tidy | One set of gh pr flags taking no value served every verb, but gh's verbs differ: `gh pr close -c 999 1120` read PR 999, and `gh pr close --comment "superseded" 1120` read none | cold-read | Each verb's own flags, as gh's help gives them |
| tidy | The row on a file the session writes could not fail: its fixture held no gh command, so a written file's gh command naming a PR went untested | cold-read | The fixture holds one; its mutant is killed |

**Held by no row.** The restore hook's exit 0 on a terminal's stdin (review pass 3): the suite's children get a pipe or nothing, never a terminal. The by-hand line it prints names `--preview-restore`. The reads' deadline starting after the window's parse (review pass 4): a 38 MB window parsed in 85 ms, so no window a test can write makes the parse outlast the budget. The restore hook's text written with `stdout.end` and its callback (review pass 6): under Bun a piped `write` can be cut by `process.exit` (SMD-2302's measure), but 9,000 characters fit a pipe's buffer, so no test writes enough to see it. The `#N` guard for words alone (review pass 2): since pass 7 a command names a PR only through gh, so the guard's only other caller is a PR link, whose url holds no `#N`.

**Why.** SMD-5185's census of 416 compaction summaries found:
- 82 of the 255 written after claims began name a ticket another worktree held under a live claim, and nothing in the summary says so;
- about 9 name a PR whose state another session changed unseen.

On 2026-12-12 a session restored from one such summary offered another session's held work as its own options. SMD-5185 decided to build arm C (whose each item is) with arm B (its state, re-read) folded in.

**What the docs check found.** The ticket asked first whether a `SessionStart` hook reports a `compact` source and can add context. It does both. A probe of Claude Code 2.1.347 against a loopback mock of the Messages API (no model, no account) showed the order: `PreCompact`, then `SessionStart` (`compact`), then `PostCompact`.
- `SessionStart`'s input has no summary, and the transcript holds no summary row when it runs.
- `PostCompact` is handed `compact_summary`, but runs after, and the docs give it no way to add context.

So the restore reads the text the summary is written from, a superset of what the summary names, rather than the summary itself (ticket comment, 2026-12-15).

**Not taken.**
- **Restoring at the next prompt from `PostCompact`'s summary.** An auto-compaction in the middle of a turn is followed by more work before any prompt, and that work runs on the summary alone.
- **Pull requests named only in a tool's result.** Numbers abound there, and the six lookups are kept for PRs the conversation named.
- **A server-side filter by place.** The restore pages every live claim and judges each itself, which is cheap at today's volumes. SMD-5194's links projection can replace these lookups later.

**Verify still owed.** The ticket's first Verify item reruns SMD-5185's census on transcripts written after this ships, once the hook is installed and pasted. It waits for those transcripts.

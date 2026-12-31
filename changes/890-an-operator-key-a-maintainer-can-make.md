# 890. An operator key a maintainer can make, and approvals from a terminal — PR 1 of SMD-5658's two (SMD-5658)

On 2026-12-21, the first approvals on stable took a new operator key, made by hand, and a hand-written curl, both from scripts in a session's cache. On 2026-12-22 the maintainer chose a repo command for the key, and both a CLI and a GUI page for approvals. This PR holds the command and the CLI; PR 2 holds the GUI page.

**What changed.**

- **`deploy/operator-key.ts`** (new). It takes `--env-file`, `--name` (default `maintainer`) and `--key-file`, and the stack's compose command after `--`. It runs five steps:
  1. **Guards.** Nothing changes until they pass.
     - There must be no key file yet.
     - The name must be one that neither `MCP_ACCESS_KEYS` nor the registry knows: a known name reads as a rotation, and `set_agent_kind` would reclassify it.
     - There must be one `MCP_ACCESS_KEYS` line, on one line, whose entries parse as the servers parse them.
     - The compose command must be the stack's own: its api is there (`ps -q api`), and compose's `--dry-run up -d api`, asked for plain progress, says the api is running and would recreate or create no container. A command missing one of the stack's files, a release's overlay say, would otherwise put another api in its place. Output it doesn't read refuses.
  2. **The key.** keygen.ts's 32 random bytes. The file is created new (`O_EXCL`), never through a link, 0600, in a 0700 directory.
  3. **The env file.** A 0600 copy under `~/.local/share/open-brain/backups`. Then the entry is appended inside the value's quotes, the line end kept, unless the file changed since step 1. The file is written to a new temp file beside it and renamed over, its mode set. Compose's `config --quiet` must take it; its words are not printed, since they can quote values.
  4. **The api.** `up -d api`, then `/v1/whoami` asked from inside the api's container (`exec -T api bun -e …`, the key on standard input), until it names the key, for up to 120 s. No route to the REST core from the host is needed.
  5. **The registry.** `set_agent_kind(name, 'operator')`, then the kind is read back.

  A failure in steps 2 to 4 undoes them: the env file put back (only while it holds this run's edit and nothing else's), the api recreated on it, the key file this run made removed, each part tried whatever the one before did. So does a SIGINT or SIGTERM: it is noted, the step it came in ends, and the undo runs in the same flow, then exit 130 or 143. Each command has a time limit, held hard: SIGTERM, then SIGKILL after a grace, and a grandchild's pipes not waited on past a bound. In step 5, what landed decides: a classification read back operator is done. From step 5 the key stands, so a failed classification prints the psql call to make by hand. The key is classified only after whoami takes it, but whoami's request registers the name (the REST core registers a key's name at its first request), so a rollback after it leaves the name taken: the undo says so, and a run again takes another `--name`. Bun must start with `--no-env-file`: a `.env` Bun loads would reach compose, which reads the shell's values over the env file's.
- **`scripts/agent-runner/approve.ts`** (new). It has three modes:
  - **`<ticket>`** reads the ticket from Linear with the runner's `linear.key`, which is the text the runner hashes at each tick. It shows the text, with hidden code points as `<U+XXXX>`. Then it reads the brain's copy. If the copy differs, it sends nothing and names which part differs. Otherwise it asks, and approves with `title_sha256` and `description_sha256` pinned.
    It reads the runner's run records as the approval rule does. Where the runner holds the ticket whatever its approvals (records it can't read, its draft PR open, a run with no end recorded), it sends nothing. After approving, it reads the records and the ticket's approvals again as the runner does, its own agent id by the runner's `brain.key`'s whoami, and asks the runner's own rule (`select.ts` `approvalVerdict`) whether it counts the approval: the brain's stamp, not this machine's clock, against the last run's end, the decider's kind, whether the approval is live, the runner's own agent. One the rule doesn't count is said in the rule's words, and ends 1. The default reasons carry the time to the second, so approving again by default replaces the approval with a new time. The runner doesn't count an approval older than its last run on the ticket. An `unchanged` answer keeps the first approval's time; one the rule won't count is said with how to approve again: without `--reasons`, or with others. A decider not of operator kind gets a note that the runner counts only an operator's approval.
  - **`--withdraw <ticket>`** withdraws the ticket's open approvals.
  - **`--list [<ticket>]`** lists the open approvals, or one ticket's history and its copy.

  The brain is the runner config's `restUrl`. The key comes from `~/.config/open-brain/operator.key` (`DEFAULT_KEY_FILE`, one definition, imported from the key command that writes the file there), or `--key-file`, read as the runner reads its own keys: a regular file of yours, one link, no group or other bits, keygen.ts's shape. It starts only with the three start flags and no risky setting in the environment, as the dry run does. A refusal is printed with the brain's code, such as `REFUSED_NOT_A_DECIDER` and the key's kind. No key is printed, and one a server echoes back is masked.
- **CI** runs both self-checks (`brain-checks.yml`, the repository job), and so does `db/ci-parity.sh`.
- **Docs.** `scripts/agent-runner/README.md` has "Approving from a terminal". `SETUP.md`'s "Configure" has the key command.
- **The start flags (SMD-5376).** `approve.ts` is the tenth command that refuses to start without the three flags, except for its self-check and `--help`, and its first line starts it with them. `start-flags-check.ts` adds it to `REFUSING` and moves its counts from nine to ten, with `README_BARE_STARTS` going from 4 to 5. The sentences in the runner README and in `docs/agent-runner.md` that name these commands now include it. CI's first run showed it was missing.
- **`scripts/check-consistency.ts`**: check 47's entry for `SETUP.md` lists the two new files, which name it in their words and never read it.
- **`scripts/copied-code.json`** records the self-check harness and the entry block, which the two new files share with the runner's other self-checks.

**Tests.** Each file has a `--self-check`:
- `approve.ts` has 61 cases on a stubbed Linear and brain.
- `operator-key.ts` has 49 cases on a stub compose command, whose whoami answers only to a key whose hash the env file lists. Five run the real process, four with a stub compose on `PATH`, one of them sending it a real SIGTERM, and one with a compose that can't be started; one runs the time limit on real children.
- 16 mutants before review, each removing one mechanism, were all killed (8 per file); review pass 1 ran 19 more on what it added, all killed; review pass 2 ran 12, of which 11 were killed and the twelfth showed step 5 deciding by the signal rather than by what landed, which is now fixed; review pass 3 ran 11, of which 10 were killed and the eleventh, the SIGKILL dropped, survived a case whose grandchild let the drain bound end the wait, now a shell busy in itself, which kills it; review pass 4 ran 8, of which 6 were killed, one survived as written wrong (it changed nothing), and one, the records not read again after the question, got a case of a run ending while the question waits, which kills it.
- An oracle (review pass 4): a harness ran approve.ts's `main` and the runner's `approvalVerdict` side by side on 43 cases of run records and approvals. It agrees on 38. The 5 others are a run with no end recorded, which approve.ts refuses and the rule, read at that moment, counts; the runner settles the run's end before it next reads approvals, as the record's "Not taken" says.
- On Linux, as CI runs them (oven/bun:1.4.3, the non-root user, the worktree read-only), all 27 runner self-checks and `operator-key.ts`'s passed, at review pass 2's commit. Among them: the copy check, the pins, the mask, the question, the restore of the env file, the registry guard and the whoami name check.

**Run against a real stack (2026-12-22).** On a scratch stack from this branch, `ob1-5658`, with every migration and the `/api` route:
- `operator-key.ts` made `scratch-operator`. It backed up the env file, the api was recreated, whoami named the key at once, and the key read back as operator.
- `approve.ts`'s `main` then ran against that REST core, with only Linear stubbed, and passed 12 of 12:
  - an approval with both pins, then `unchanged` on the same approval again;
  - the listing showing it live and matching the copy;
  - the stack's unclassified write key refused `REFUSED_NOT_A_DECIDER`;
  - an edited title sending nothing, and a ticket with no copy sending nothing;
  - a ticket with no description approved on the empty string's pin;
  - a withdrawal, and the history showing it withdrawn;
  - nothing to withdraw on a second withdrawal;
  - the key in nothing printed.
- The stack and its secrets were removed afterwards.

**Run against a real stack, review pass 1 (2026-12-22).** On the same scratch stack brought up without `compose.api-public.yaml`, as SETUP.md's is:
- a compose command with `compose.host-ports.yaml` added was refused at the guards, naming the postgres recreate, with nothing changed;
- a SIGINT sent during step 4's `up` ended the run 130, with the env file put back byte for byte, the api recreated on it, the key file removed and no registry row;
- the stack's own command made and classified the key, whoami answering from inside the api's container.

**Run against a real stack, review pass 2 (2026-12-22).** On the scratch stack brought up with `compose.api-public.yaml`:
- with `COMPOSE_PROGRESS=quiet` set, the stack's own command made and classified a key;
- a command without the `/api` file passed the guard and made one too. Its up touches only the api and what it depends on, which that file leaves alone, and it left the proxy's route as it was;
- `approve.ts`'s run-it passed 13 of 13: a repeat with the same reasons said `unchanged` and to withdraw first, and a repeat with the timed default reasons replaced the approval.

**Run against a real stack, review pass 4 (2026-12-22).** On the scratch stack with the `/api` route, a second key standing in for the runner's `brain.key`:
- `approve.ts`'s run-it passed 13 of 13 with the runner's rule judging each approval;
- against run records in a temp runner state, the brain's own stamp decided: a run that ended just now put the approval inside the margin (the rule's words, exit 1), one that ended eleven minutes ago didn't (exit 0), and a run in flight sent nothing. The brain's clock ran 27 ms from this Mac's.

**Review passes.** Four passes, five readers, with the real-stack runs above.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | An interrupt's undo ran beside the main flow: a SIGTERM during whoami could end 0 with a key that stopped working, and a Ctrl-C during the up left the key file behind | cold-read, run-it | The interrupt is noted and the main flow ends the step, then undoes |
| 1 | A failed restore skipped the rest of the undo; a failed key write left a partial key file | cold-read | Each part of the undo tried and said; step 2 undone too |
| 1 | SETUP's own stack has no `/api` route, so whoami from the host failed every time; a compose command that wasn't the stack's own could recreate the api from other files | walkthrough | whoami from inside the api's container, `--url` gone; the `ps` and `--dry-run` guards |
| 1 | The self-check never checked that the key was sent, nor its interrupt case the handler | mutant | Whoami answers only a key the env file lists; interrupt cases at config, up and whoami |
| 1 | An `unchanged` re-approval, kept at its first time, exits 0 though the runner won't count it | cold-read | Default reasons timed to the second; `unchanged` says to withdraw first |
| 1 | A partial Linear answer was taken; ticket keys and lengths looser than the brain's | cold-read | Errors refuse; 115's key rule; UTF-16 lengths |
| 2 | The undo removed a key file another run had made between the guard and this run's open | run-it | Only the file this run made is removed |
| 2 | The dry-run guard passed on output it didn't read (json or quiet progress, a prefix, nothing) | run-it | Plain progress asked; the api's `Running` line as a positive control |
| 2 | A key echoed past a cut line was printed in part: the mask ran after the cut | run-it | Each answer masked whole before it is read |
| 2 | An interrupt in step 5 ended the process unsaid; SIGTERM exited 130; a hung child left the process deaf | cold-read | The handler stays through step 5; 128 plus the signal; a time limit per command |
| 2 | The restore could overwrite another hand's edit; a crash left the env file's temp copy unignored | cold-read | Restore only over this run's edit; `.env*.tmp` ignored |
| 2 | An approval within ten minutes of the runner's run, or while its PR is open, was made and exited 0 though it won't count | cold-read | The runner's run records read; nothing sent until it would count |
| 2 | Step 5 decided by the signal: a classification that landed read as not made | mutant | What landed decides |
| 3 | approve.ts's runs gate compared this machine's clock to the run's end, where the rule compares the brain's stamp; let a run in flight pass; and exited 0 on an `unchanged` approval it could tell won't count | cold-read | Before sending, only what holds the ticket; after, the brain's stamp judged by the rule's comparison, exit 1 when it won't count |
| 3 | The time limit sent one SIGTERM and waited on the pipes: a child deaf to it, or a grandchild holding them, outlasted it | run-it | `spawnRun`: SIGKILL after a grace, the pipes not waited on past a bound |
| 3 | A rollback after whoami left the name registered, so a run again was refused, unsaid; the record said no row was left | cold-read | The undo says so; the record corrected |
| 3 | The held, unreadable-time and margin-boundary cases passed with their mechanism removed | mutant | Cases for each, the boundary at exactly ten minutes |
| 4 | The judgement after sending mirrored the rule's time test alone: an approval of an agent-kind decider, not live, of the runner's own agent or with a time the rule can't read exited 0; records that can't be read sent and exited 0 | run-it | The runner's own rule on the runner's own reads, the records read again after the question; unreadable records refuse |
| tidy | A compose command that can't be started threw out of `Bun.spawn`: a stack trace and exit 1 at the guards, where the header says 2 | cold-read | `spawnRun` answers 127, so the guards refuse with nothing changed |

**Tidied while the files were open.** After the fourth pass, two tidy readers read the diff by slice. They found stale docblocks: one said the run's end was on the brain's clock, and the exit codes were undersold. They also found dead or derivable code (an unused flag of whoami's answer, a variable declared outside where it is read), two helpers for repeated text, test labels that no longer matched, `nine` names in the start-flags check that now count ten, and lines past their wraps. The self-checks' rows are the same before and after but for one reworded label. Two things the read named were then fixed at the maintainer's word: `DEFAULT_KEY_FILE`, defined alike in both files, is defined once, in the key command, and imported by `approve.ts`; and a list of one entry is said as "1 entry", not "1 entries".

**Not taken.** A run with no end recorded (in flight, or died before step 0 settled it) holds the ticket in approve.ts, though the rule, read at that moment, reads it as ending at its start and counts an approval ten minutes on: the runner's step 0 settles the run's end before its next read of approvals, so an approval given now would stop counting then. A died run that settles as an environment failure, which the rule skips, is the one case refused that would have counted; approve again once it has settled. Env files whose names hold no `.env` have temp files the new ignore lines don't cover; `deploy/.env` is covered.

The ticket's Verify is on stable, with the real board and the runner's dry run. It waits for this to merge.

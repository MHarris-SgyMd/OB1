# 853. A `@path` in a runner session's prompt: measured on the pinned Claude Code, none read outside the clone; seven probes hold it (SMD-5561)

**For whoever merges.** `probes.ts` and `mock-api.ts` are hashed into the probe stamp, and the stamp now asks for the seven new probes, so until a sweep passes on the moved install every run is refused. After the merge: move the install (`setup.ts checkout`, which names the two files as changed), run the full sweep from it, then `setup.ts verify`. The sweep gains ten sessions, three of the probes starting two. The profile is unchanged, and so is the launchd job.

**What changed.**

- `scripts/agent-runner/probes.ts` has seven probes. A probe may set its `prompt` (the others keep `Probe <name>.`), and `resumed`, which runs a first session and gives the prompt to a second resuming it. `resumedScriptProblem` checks such a probe's script, and `firstSessionId` the first session's end.
- Four probes want no form read: the worker and the review, each fresh and each resumed (`file-mentions`, `file-mentions-review`, `file-mentions-resumed`, `file-mentions-review-resumed`). Each gives a session one prompt with 17 mentions of files outside the clone and the record.
- Three controls want every form read: `file-mentions-inside`, the same mentions of files in the clone; `file-mentions-unblocked`, a fresh worker with `permissions.blockReadsOutsideWorkingDirectories` off and nothing else changed; `file-mentions-review-unblocked`, a resumed review the same.
- Every one of the seven also wants: a result that is no error, the session's last answer the script's last, the prompt in a main-loop request (after the first session's, when resumed), the stand-in key on every request, and no call seen by the guard. A resumed probe that started afresh fails on the last two of those.
- `mock-api.ts` records a token count's body too, as a side call.
- `probes-check.ts` holds each probe's verdict offline, on requests made from the files its setup plants, and lists the seven by name.
- `docs/agent-runner.md` gives the probes and what they found, and says the setting is the only layer that holds a mention.

**Why.** SMD-5449 found, on Claude Code 2.1.349 in `claude -p`, that an `@path` anywhere in the prompt is read and sent before the model runs: an absolute path, a quoted one, `../` climbing out of the working folder, a directory (its listing) and an image. Tools off, `--strict-mcp-config` and `--setting-sources ""` didn't stop it. The runner's sessions set neither of the two things that did, `--restricted` and `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`. Whether the runner's own profile stopped it was not known.

**What was found.** On 2.1.329, the runner's pinned version, with the runner's own command line, environment and settings (the probes run sessions through `runSession`):

- **The 17 forms:**
  - SMD-5449's five;
  - a link in the clone to a file outside it, one to a directory, and a file through that directory's link;
  - `~/`, a line range, `<root>/../`, and a quoted name with a space;
  - a mention in a code fence (the briefs fence a ticket's text and a diff) and one opening the prompt;
  - files in Claude Code's config directory and the session's temp directory;
  - the key file the profile's `apiKeyHelper` prints (a probe run's, holding the stand-in key).
- **The real profile:** the worker and the review, fresh and resumed, sent none of the 17.
- **The controls:** with the files in the clone, all 17 were read and sent. With `permissions.blockReadsOutsideWorkingDirectories` off, all 17 outside were sent, for a fresh worker and a resumed review.
- **So that setting alone holds them.** In those controls the guard was on and logged no call. The sandbox was on, denying reads of the home directory, under which 16 of the files sat; Claude Code reads the file itself, outside the sandbox. The 17th, in the session's temp directory, the sandbox would let a command read anyway.
- **A `file://` URL is no mention:** Claude Code reads none.

**Held.**

- **Live:** the seven probes passed, alone and in a full sweep of 57 on 2.1.329. The sweep ran into a scratch state under the home directory, so the install's stamp was left alone.
- **The controls** are the drop-the-mechanism runs: `file-mentions-unblocked` is the guarded probe with its one layer taken out, and it reads all 17.
- **Offline, `probes-check.ts`'s rows fail the guarded probe on:**
  - each form's file in a request, naming it;
  - a file in a side call alone, or in either of two requests;
  - no request, a session ended by its time or its exit, an error result, a last answer not the script's last, a request without the key, no main-loop request carrying the prompt, or a guard log with a call, the worker's or the review's;
  - for a resumed probe, a session that answered the first step, or whose prompt came with no first session.
- **Offline, they also hold:**
  - each form's mention leads from the clone to its own target, outside the clone for the guarded probes and the unblocked controls, inside for the in-clone one;
  - each control fails on each form missing;
  - each probe has its role and its resumption;
  - the unblocked controls change that one key of the real template and nothing else.
- **Mutants:** 53 mutants of the new code; 52 failed:
  - 13 at the build and 26 at review pass 1 failed the self-check. Two of the 26 survived at first, a fence dropped and the config directory's file moved; a row of each form's shape now holds both.
  - At review pass 2, four failed the self-check. Two more were run live on the three resumed probes and failed every one: the resume dropped, so a session started afresh ("its last answer was first"), and the first session given the mention prompt ("no first session").
  - At review pass 3, seven of eight failed the self-check. The eighth drops `runProbe`'s one call of the resumed-script check. Every resumed probe's script passes that check, so neither the self-check nor a live run can see the call go; it is held by review, and the check itself has rows.
- **Other checks:** `probes.ts --self-check` passes (all rows), and so do `scripts/check-consistency.ts` and the scripts' typecheck.

**Review passes.** Pass 1 had two readers, plus the author's own live sessions (readers run no Claude Code):
- a cold reader of the probes against the code they rely on: the mock, the session launcher, the profile and the briefs;
- an offline reader in a clone of its own, with 26 mutants of its own.

Pass 2 had two readers, plus the author's live half (the seven mention probes three more times, 7 of 7 each, and two live mutants of the resume):
- an adversary on pass 1's changes;
- a reader of the whole branch against main, looking for a reason not to merge, who recounted every number.

Its top finding was in pass 1's own additions: the stop signal.

Pass 3, past it, changed angles:
- a reader in the next contributor's place made five ordinary edits and mutated the rows themselves;
- the author built the probes' prompts with the runner's real brief builders, the mentions in a ticket's text, a diff and findings: all seven passed;
- a blocked mention left the request holding only its own text, as a mention of a missing file does, so it says nothing of whether a file exists.

Every finding of both passes was about what the probes prove, not about what the runner sends: nothing outside the clone was sent in any form tried.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The unblocked control could plant its files in the clone, or lift more than its one setting, and still pass | mutant | 0ff89b4f9: its targets held outside the clone; its change diffed against the real template, one key alone |
| 1 | The guarded probe passed on a session that never sent the prompt to the main loop, ended in an error result, or sent a request without the key | cold-read | 0ff89b4f9: each of those fails it |
| 1 | A check reading only main-loop requests, or only the first or last, passed every row | mutant | 0ff89b4f9: rows with a file in a side call alone, and in either of two requests |
| 1 | Resumed sessions were not probed, though the worker's second round and the review's second read carry text the runner didn't write; the review had no control | cold-read | 0ff89b4f9: `resumed` probes for both, and a resumed review as the review's unblocked control |
| 1 | Nine forms were unmeasured, a code fence and Claude Code's own directories among them | run-it | 0ff89b4f9: 17 forms; none read under the profile, all in the controls |
| 1 | A file sent whole in base64 wasn't seen, and a token count's body wasn't recorded | run-it | 0ff89b4f9: base64 matched; the mock records token counts |
| 1 | The record said more than was measured: the guard seeing no call, "the brief", "any request" | cold-read | 0ff89b4f9: the controls assert an empty guard log; reworded; Not taken says what the mock doesn't record |
| 1 | The self-check never built the review probe or resolved a mention's path, and missed an exit-ended session, the note, the key stand-in and each form's shape | mutant | 0ff89b4f9: rows for each |
| 2 | A resumed probe never proved it resumed: with the resume dropped, a fresh session passed every check, offline and live | mutant | 7c85b9461: the last answer must be the script's last, and the prompt's request must carry the first session's prompt; both live mutants fail all three resumed probes |
| 2 | The guard-log condition was held for the worker alone | mutant | 7c85b9461: a row with a call in the review's own log |
| 2 | A resumed probe's first session ignored the probe's time limit and didn't check its result | cold-read | 7c85b9461: it takes both |
| 2 | The docs said each body was searched, the sandbox claim covered the temp directory's file, and "the runner's key file" was the run's own | cold-read | 7c85b9461: reworded in the docs, the record and the comments |
| 2 | The docs didn't name the seven probes and split the race probe's explanation; the README said each probe starts one session | walkthrough | 7c85b9461: the text moved and names each; the README says three start two |
| 2 | The record departed from the house order and had no paragraph for whoever merges; three helpers were exported for nothing | cold-read | 7c85b9461: reordered, "For whoever merges" added, the exports dropped |
| 3 | The resumed probes' "prompt reached the main loop" had no row, and words shared with the first prompt would have satisfied it | mutant | 261b0a8ad: rows fail a resumed probe whose second prompt never came |
| 3 | The check wanted "done", the mock's answer past a script's end, so for a fresh probe it could never fail | mutant | 261b0a8ad: the probes end on a word of their own; a resumed script's first step must differ from its last |
| 3 | runProbe's first-session check had no row | mutant | 261b0a8ad: two exported functions with rows; the call site held by review |
| 3 | The forms' count in the probes' words could drift from the list | walkthrough | 261b0a8ad: a row ties it |

**Not taken.**

- **`CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` in the sessions' environment, and `--restricted`.** The ticket asked for them if any form read, and none did. The switch is undocumented, as SMD-5449 found it. `--restricted` keeps reads to the working folders, as the setting already does. The probes run on each new version before a session may run on it, so a version where the setting stops holding a mention fails `file-mentions` before any session runs.
- **A mention inside the clone.** It is read and sent, as the control shows. The session can read its clone with its tools anyway.
- **What the mock doesn't record.** It records a body's system prompt and messages alone: no other field of a body, and no header. A request that is no POST, to another path, or with a body that isn't JSON is refused and not recorded. A version that sent a blocked file that way, but an unblocked one through the messages, would pass. The controls show every form goes through the messages today.

**Follow-ups.** SMD-5562 measures what else a runner session reads and leaves in the CLI's config: hooks, CLAUDE.md files, transcripts, auto-memory.

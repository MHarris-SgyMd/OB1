# 706. One harness for a job's background suites, `.github/ci/legs.sh` — portable-server, db-schema and data-layer no longer each keep their own, and check 34 refuses a suite in the background that nothing reads (SMD-4722)

**What changed.**

- **`.github/ci/legs.sh`** is new. It holds data-layer's `leg()` and its collect loop, because review had hardened that copy (SMD-3195, SMD-3468):
  - `legs.sh start [--stamp] GROUP LIMIT_S NAME -- COMMAND…` starts one leg. The command runs in a subshell that outlives the step. It runs under `timeout`, with a kill 10 s after the limit. Its output goes to `$RUNNER_TEMP/NAME.log`. Its exit code goes to `NAME.rc` by a rename, so collect never reads half a file. Each leg is recorded as one line of `GROUP.legs`: its name, the second it started and its limit. A leg's name must be a plain file name. A name is refused if any group has used it, or if its log or exit code is already there. `--stamp` opens each log line with the seconds since the leg started, as data-layer's logs did. Variable assignments before the call reach the command.
  - `legs.sh collect GROUP TITLE` waits on each leg up to its limit plus 30 s. It prints a passing leg's log folded and a failing leg's log open. Then it prints one summary line for each leg. The summary is read from `report()`'s `N assertions:` line, with or without a stamp. It fails when a leg failed, wrote no exit code, or wrote an exit code but no log. It also fails when a `test-*.log` in `$RUNNER_TEMP` belongs to no leg.
  - `legs.sh --self-check` runs 26 cases in scratch `$RUNNER_TEMP` directories. The repo-consistency job runs it beside `reads.sh --self-check`.
- **portable-server** starts `test-server.ts` and `test-thoughts.ts` as legs, both under the same 300 s limit. It collects them in the step that waited on them before. They used to be two raw `( … ) &` subshells. A third suite added that way would have run with nothing reading its exit code, and the collect step had no check for that.
- **db-schema** starts its two `test-schema.ts` runs as legs and collects them in the same step. The legs are named `test-schema-default` and `test-schema-768`, so a stray `test-schema` log would be caught as belonging to no leg. Their limit is 480 s. It was 15 minutes, but the job's `timeout-minutes` is 10, so the job's own limit always ran out first. A hung run was then cancelled with nothing printed, which is what the step's limit exists to prevent. The step took 218 s on main's run of `8e982f103`. This limit change goes past the ticket's scope. It was made because the limit had to be rewritten in seconds anyway.
- **data-layer** starts its two legs with `legs.sh start --stamp` and collects them with `legs.sh collect`. The stamp now counts from each leg's own start, not from the start step's. The two legs start within a second of each other. The CPU step now reads the legs' start time from `data-layer.legs`, so `data-layer.started` is gone.
- **Check 34** counts a suite run in the background only if it is a leg, and a step of the same job collects the leg's group after it. That collect's failure must fail the job. So the collect must not be under `continue-on-error`, swallowed by `|| true` or `|| :`, or itself sent to the background. Its step may be skipped only on a run that already fails. So the step must have no `if:`, or one whose parts are joined by `&&` and are each `success()`, `!cancelled()`, `always()` or a matrix comparison that check 34 decides for the matrix cell. A collect under `failure()`, an event's name or a step's outcome is skipped on some runs that pass, so it does not count. When the step's `if:` is the only reason a collect does not count, the check's message says so. As with a suite, the check does not read other ways to drop the collect's exit code, such as `|| echo …`, `if ! … collect …` or `set +e`. Check 34 reports:
  - a suite that its step's text sends to the background any other way. That covers a suite that a lone `&` ends; a suite inside a compound command that `&` ends (`( … )`, `{ …; }`, `if … fi`, a loop's `… done` or `case … esac`); a `coproc`'s command, named or not; and a suite in a process substitution, `<( … )` or `>( … )`. In a `case`, a pattern is read as a pattern, so `done)` closes nothing. A comment after a command is dropped before the reading;
  - a leg that no step collects after it;
  - a leg whose group is quoted or a variable, since the check cannot match it to a collect.

  The check also reads a call of `legs.sh` by a quoted path, such as `bash "$GITHUB_WORKSPACE/.github/ci/legs.sh" start …`. It does not see what the step's text does not show. It misses a call through a variable holding the path, and a suite passed to a function that backgrounds it, as data-layer's `leg()` did. It also misses a suite in a function body when `&` sends the function's call to the background. And it reads a collect's words inside a heredoc as a collect. A script that is not a suite, such as a server started with `&`, is not held to this rule. Four probes hold this reading. Among the cases they cover: a raw `( … ) &` leg; a run waited on by its pid; a collect before its start or in the background; a collect in an earlier step, or under `failure()`, a step's outcome or a matrix value check 34 cannot decide; a loop and an `if` sent to the background; a group after `time` or `!`; a named `coproc`; a `case` whose patterns are keywords; a comment holding an `&`; and an `echo` that names `done`. One probe row pins the old `leg()` shape as read in the foreground: the blind spot named above.
- **Check 35** reads a leg's suite, and the assignments before the call, the same way it read `leg()`'s. A probe now holds this.
- **`.github/ci/changes.sh`'s CHARGES** gives `legs.sh` to portable-server, db-schema and data-layer, the jobs whose steps run it, and its self-check has a row for it. Check 53's `JOB_MAP_READERS` lists it with no other reader.
- **The printed names change.** A leg prints under its name: portable-server's are `test-server` and `test-thoughts`, where they were `test-server.ts` and `test-thoughts.ts`. db-schema's are `test-schema-default` and `test-schema-768`. The step used to print `test-schema.ts at the default width`, and closed with a `test-schema.ts` header over `default width:` and `768 width:` lines. A refused start's annotation is now titled with its group (`data-layer`), where data-layer's `leg()` titled it `SQL data layer`. Collect's annotations keep each job's title. Nothing in the repo reads the old wording.
- **MAINTAINING.md**'s note on the schema step names the legs and the 480 s limit, and points to `legs.sh`.
- **`db/test-support.ts`**'s comment on `report()`'s summary line names `legs.sh`'s collect as what greps it. Only the comment changed.

**Not taken.**

- The ticket's optional summary from `OB1_TEST_COUNTS`, instead of grepping `report()`'s wording. This change moves the harness and keeps what it prints. Reading the summaries from another source is a change of its own.
- A same-step mode for db-schema. db-schema needs none: it runs `start` and then `collect` in one step.

**Held.**

- **The ticket's Verify:**
  - shellcheck passes on `legs.sh` and `changes.sh` at 0.9.0, 0.10.0 and stable, each after a positive control that fails. actionlint 1.7.7 passes on the workflow, after a positive control that it flags: an unquoted variable in a `run:` body.
  - `bun scripts/check-consistency.ts` passes, including checks 34, 35, 51, 53 and 55.
  - Whether each job prints the same legs, summaries and exit codes as main's last run, under the names above, is left for this PR's CI to show.
  - Mutants: see below.
- **`legs.sh --self-check`** passes its 26 cases on Ubuntu 24.04's bash 5.2, the bash CI's runner has.
- **`changes.sh --self-check`** passes, and so does db's typecheck after the comment edit.
- **The scripts' typecheck** (`bunx tsc --noEmit` in `scripts/`, in the repo-consistency job) passes. This PR's first CI run failed it: `named` in `backgrounded()` had no type it could infer (TS7022), and it now has one.
- **Mutants:** of 46, 43 are caught, two are equivalent and one is not caught.
  - **The workflow,** each caught by check 34:
    - portable-server's second suite started as a raw `( … ) &` subshell, as before. This is the ticket's first mutant;
    - portable-server's collect naming another group;
    - db-schema's collect moved before its starts, in the same step;
    - data-layer's collect under `continue-on-error`;
    - db-schema's 768 run started with a bare `&` and waited on by its pid, as before.
  - **CHARGES** without data-layer on the `legs.sh` row: check 53 names data-layer.
  - **Check 34's reading,** each caught by its probes:
    - nothing read as in the background;
    - every leg read as collected;
    - unheld runs counted as run;
    - `--stamp` not read as part of a start;
    - a collect earlier in the same step counted;
    - a quoted path to `legs.sh` blanked like any other string;
    - a collect swallowed by `|| true` counted;
    - no compound keyword opening a group;
    - a keyword read anywhere, not only where a command starts;
    - a case pattern's `)` closing the case;
    - a `coproc`'s command read as run;
    - a `coproc` never ended by its list's end;
    - a process substitution read as a subshell;
    - a collect in the background counted;
    - a collect step's `if:` not read;
    - a collect in an earlier step counted;
    - `time` and `!` not read as starting a command;
    - only the innermost group read for a process substitution;
    - a named `coproc`'s name read as its command;
    - a case pattern's words read as keywords;
    - a comment after a command read as shell;
    - any part of a collect's `if:` that reads the matrix taken;
    - a matrix comparison taken in a job with no matrix;
    - `success()` refused;
    - a collect refused for its `if:` told that nothing collects its leg;
    - a collect's matrix comparison on a boolean value counted.
  - **`legs.sh`,** each caught by its self-check:
    - the log no leg wrote failing nothing;
    - a name used twice taken;
    - an exit code with no log passing;
    - the `124, over the … limit` wording lost. This is the ticket's second mutant;
    - the `137, killed: …` wording lost;
    - a name shaped as a path taken;
    - collect passing whatever failed;
    - the leg's subshell keeping `-e`, so a failing suite writes no exit code;
    - a refused start recording its leg first;
    - a start recording its leg before its log-already-there refusal;
    - collect waiting an hour past a leg's limit instead of 30 s. The self-check hangs, and the harness stops it.
  - **Not caught:** a stamped leg's exit code read as `$?` instead of `PIPESTATUS[0]`. Under `pipefail` the two differ only when the stamp itself fails, as on a full disk. The leg then fails with `$?`, but passes on its suite's exit code with `PIPESTATUS[0]`. No self-check case makes the stamp fail.
  - **Equivalent:**
    - a case item's `;&` read as a `;` followed by a background `&`. That `&` always comes after the item's list has ended, inside its `case`, where the scan has already moved past the command;
    - a group check 34 cannot read (`""`, `$G`) treated as a name. No collect can name such a group, so the leg is reported either way. Only the message differs.

**Review passes.**

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Check 34 read a leg whose `legs.sh` path or group is quoted or a variable as a suite run in the foreground, so a leg nothing collects passed | mutant | a quoted path to `legs.sh` is read, and a group check 34 cannot read is reported; probe job d, 3ab66e384 |
| 1 | A collect swallowed by `\|\| true` still counted as collecting its legs | mutant | a swallowed collect does not count; probe job d, 3ab66e384 |
| 1 | `backgrounded()` read a loop, an `if` or a `case` sent to the background as run, where the record said "any other way" | mutant | a scanner of compound commands, each opened and closed only where a command starts; a probe of eight shapes, 3ab66e384 |
| 1 | The record said a refused start in data-layer's `cd` subshell now fails the step; under `-e` the subshell's `exit 1` already did | run-it | the sentence is gone, 3ab66e384 |
| 1 | portable-server's and db-schema's printed leg names changed, and the record did not say so, though Verify compares the output | walkthrough | the record names the changes, 3ab66e384 |
| 1 | `legs.sh`'s header and the Changelog said "a later step" collects, where db-schema collects in the same step, after its starts | cold-read | "a step … after it", 3ab66e384 |
| 1 | The self-check had no case for the `137` wording, and checked that a refused start records no leg only after the first four refusals | cold-read | a leg that ignores TERM, and the check after the name-used and log-already-there refusals too, 3ab66e384 |
| 2 | Check 34 read a `coproc`'s command and a process substitution as run; and its comments said it reported a suite sent to the background "any other way", though a suite passed to a function that backgrounds it, as data-layer's `leg()` did, is not seen | run-it | `coproc` and process substitution are read; the comments, `legs.sh`'s header and the record say what is not seen; a probe row pins the `leg()` shape, 3ab66e384 |
| 2 | A collect sent to the background still counted as collecting its legs | run-it | it does not count; probe job e; the record names the other ways to drop a collect's code that are not read, 3ab66e384 |
| 2 | `ScriptRun`'s comment said check 35 does not read an unheld run; checks 35 and 44 read every run | cold-read | the comment says so, 3ab66e384 |
| 2 | MAINTAINING.md's "the self-checks after it" came to read as being about `legs.sh` | cold-read | "after the schema step", before the `legs.sh` sentence, 3ab66e384 |
| 2 | A refused start's annotation is now titled with its group, where data-layer's said `SQL data layer`, and the record did not say so | cold-read | the record says so, 3ab66e384 |
| 3 | A collect in a step under an `if:` such as `failure()` or an event's name still counted, though on some runs it never runs | mutant | a collect counts only in a step with no `if:`, or one that also runs after a failure; probe jobs g and h, 3ab66e384 |
| 3 | Three mutants of check 34 passed its probes: a collect in an earlier step counted, `time` and `!` not read as starting a command, and only the innermost group read for a process substitution | mutant | probe rows for each: job f, `time { …; } &`, `! { …; } &`, `diff <( (…) ) f`, 3ab66e384 |
| 3 | A named `coproc`'s group or loop was read as run in the foreground | run-it | a word after `coproc` followed by a compound command is read as its name; probe rows, 3ab66e384 |
| 3 | In a `case`, a pattern that is a keyword (`done)`) was read as one, so a case sent to the background was read as run | run-it | a case's patterns are read as patterns, and only `esac` ends it there; a probe row, 3ab66e384 |
| 3 | A suite in the foreground whose comment holds an `&` was read as in the background | run-it | a comment after a command is dropped before the reading; a probe row, 3ab66e384 |
| 3 | The record called `$?` for `PIPESTATUS[0]` equivalent, but the two differ when the stamp itself fails | cold-read | the record lists it as not caught, and why, 3ab66e384 |
| 4 | A collect's `if:` was taken when any part of it read the matrix: a boolean matrix value, `contains(matrix…)`, or a comparison in a job with no matrix | run-it | a matrix part counts only as a comparison check 34 decides for a cell of a matrix it reads; probe jobs i and j, 3ab66e384 |
| 4 | A collect under `success()` was refused, and one refused for its step's `if:` was told that nothing collects its leg | run-it | `success()` counts; the refusal names the `if:` and what is taken; probe job k and an assertion on its message, 3ab66e384 |
| 4 | The comment and the record said a counted collect's step "runs after a failure", which no `if:` and a matrix comparison do not | cold-read | both say the rule: a step skipped only on a run that already fails, 3ab66e384 |
| 4 | Two messages in check 34 still said "a later step", where db-schema collects in its starts' own step | cold-read | "a step after it", 3ab66e384 |
| 4 | The record's limits left out `\|\| echo` after a collect, a suite in a function whose call is sent to the background, and a collect's words in a heredoc; and the self-check's comments left out three of its cases | cold-read | the record and both comments name them, 3ab66e384 |
| boyscout | A collect's matrix comparison with a boolean or number value counted as decided, though check 34 reads such a comparison as unread and GitHub compares it as a number, so `true == 'true'` is false | cold-read | such a collect does not count; probe job i |

**Tidied while the files were open.** Two tidy readers, one on the code's comments and one on this record and MAINTAINING.md's paragraph, each in its own copy:

- **Comments:** 22 items in `legs.sh`, the workflow, `db/test-support.ts` and check 34's code. Among them, check 34's block comment now gives the whole collect rule, `scriptRunsIn`'s comment says it returns the unheld runs too, and the forwarder deploy-stack starts with `&` is named for what it is. Each file says the same code as before.
- **This record and MAINTAINING.md:** 24 items that split long sentences and say "exit code" for "code". Every number, code span, quoted span and table row is as before.
- **One fix the code reader found:** a collect's matrix comparison with a boolean or number value counted, the table's boyscout row.

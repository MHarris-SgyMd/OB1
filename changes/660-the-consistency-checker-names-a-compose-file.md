# 660. The consistency checker names a compose file or a workflow that does not parse, and prints its other findings in the same run — five parses had no `try`, and the run ended on Bun's stack trace (SMD-4888)

**What changed.** Five calls of `Bun.YAML.parse` in `scripts/check-consistency.ts` are now inside a `try`, as their neighbours are. A file that does not parse is a violation filed under the file, "does not parse, so check N cannot read …", and the check goes no further with that file:

| Check | What it parses | It then |
| --- | --- | --- |
| 18 (the type-checked directories) | `.github/workflows/brain-checks.yml` | returns |
| 40 (the healthcheck start periods) | `deploy/compose.yaml`, `deploy/edge/compose.yaml`, `deploy/federated/compose.yaml`, in a loop | goes on to the next file |
| 51 (`RUN_ALL_JOBS`) | `.github/workflows/brain-checks.yml` | returns |
| 37 (the dashboard) | `deploy/compose.yaml` | returns, having first said a dashboard or alert-rules file that is missing |
| 38 (the alert rules) | `deploy/compose.yaml` | returns |

A check that returns says nothing more in that run, and nothing of the other files it reads: the type-checked directories' pins (18), the changes script's `RUN_ALL_JOBS` line (51), the dashboard's and the alert rules' own rules (37 and 38). Those show at the next run, once the file parses.

The ticket counted four calls, by a search for `Bun.YAML.parse(readFileSync`. Check 37's is the fifth: it parses a text it has already read, so that search did not show it.

**Why.** A throw outside a `try` ends the whole checker. Measured on main (f7150dea1) in a private clone, each of the 34 tracked YAML files in turn given a last line `broken: [unclosed`, which Bun.YAML refuses in every one: four runs end on a stack trace, and they are the four files above. The trace names the checker's line and not the file, and no "FAIL — N violation(s)" list is printed. Of the other 30 runs, 19 end with the list and 11 pass.

On main the first throw hides the ones behind it: a workflow that does not parse stops in check 18, and a `deploy/compose.yaml` that does not in check 40. So checks 51, 37 and 38 were read in the code and then shown by mutant (below).

**Held.** Nothing. No probe or CI step breaks a file of the tree and runs the checker: its probes hold each rule on a text. The runs below were made by hand, in private clones.

**Measured after.** The same 34 runs with this checker: none ends on a stack trace.

| The file broken | main | this checker |
| --- | --- | --- |
| `.github/workflows/brain-checks.yml` | a trace in check 18 | the list, 64 violations: 13 say it does not parse, checks 18 and 51 among them |
| `deploy/compose.yaml` | a trace in check 40 | the list, 14 violations: 9 say it does not parse, checks 40, 37 and 38 among them |
| `deploy/edge/compose.yaml` | a trace in check 40 | the list, 3 violations, each saying it does not parse, check 40's among them |
| `deploy/federated/compose.yaml` | a trace in check 40 | the list, 2 violations, each saying it does not parse, check 40's among them |
| each of the other 30 | the list, or a pass | the same output, byte for byte |

- **Each `try` alone.** Five mutants, each this checker with one parse put back outside its `try` and the file it reads broken: each ends on a stack trace in its own check's function (`checkTypecheckSurface`, `checkHealthcheckStarts`, `checkRunAllJobs`, `checkDashboard`, `checkAlertRules`).
- **The ticket's own case,** a `---` line before `services:`, which leaves the file's aliases unresolved: on main each of the three compose files ends on the trace in check 40; with this checker each ends with the list, of 14, 3 and 2 violations.
- **A merge's conflict markers** left before `services:` or `jobs:`, the likeliest way one of these stops parsing: each of the four ends with the list, of the same 64, 14, 3 and 2 violations.
- **A missing file beside a `deploy/compose.yaml` that does not parse:** with the dashboard or the alert rules moved away, the list still says the file is missing, as it does with the compose file sound.
- **A file that parses to something else** ends with the list on main and here alike: the workflow as two documents (212 violations) or emptied (213), and each compose file emptied (72, 10 and 1).
- **A reviewer's runs,** in clones of its own: the sweep, the mutants and the forms above came out the same, and of its 236 runs of this checker in all, many of them with one of the four files broken in another way (cut short, tabs, bytes that are not UTF-8, a byte-order mark, 20,000 levels of nesting, an alias to itself, keys nulled or mistyped), five end on a trace. None of the five is a file that does not parse: they are of two kinds, both under Not taken.
- **The tree as it stands** passes, as on main. `scripts/` type-checks.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | check 37 parsed `deploy/compose.yaml` before it read the dashboard and the alert rules, so with a compose file that does not parse it returned without saying one of them is missing, and check 38's "check 37 said it is missing" no longer held | cold-read | the parse moved below the two reads |

**Tidied while the files were open.** Five comments of the checker and two passages of this record. Three of the comments were untrue on main: the header's entries for checks 18 and 40 each named one fewer than the check reads (`mcp-server/`, `deploy/federated/compose.yaml`), and check 38's said check 37 always says a missing alert-rules file.

**Not taken.**

- **The violations that follow from the one cause.** Of the 64 for a workflow that does not parse, 51 follow in check 34: having said the file does not parse, it goes on with no step read, so 49 suites are each reported as run by no step, and 2 of its own readings as broken. A `deploy/compose.yaml` that does not parse brings 5 such: three ports reported as not published, the project's `name:` as missing, and a reading of check 60's as broken. Each of those parses was already in a `try`, and gives the same on main for a file that does not stop the checker (the three port rows for `deploy/compose.host-ports.yaml`). The true cause is in the list; for the workflow it is the list's first entry.
- **Anything that fails when a `try` is taken out again.** It would be a step that breaks a file of the tree and runs the checker, 8 to 21 s a run on the maintainer's Mac, by its load.
- **A file that parses to nothing, or to two documents.** No run ended on a trace; what the list says then was not read for sense.
- **A workflow that parses and whose `steps:` is not a list** (a job's step dashes lost, so that it reads as a mapping) ends on a trace in check 18, `TypeError: {} is not iterable`, here as on main. Check 18's loops take a job's `steps` as a list unasked, where check 23's reader asks.
- **A file that is missing.** With the workflow moved away, main ends on a trace in check 18 and this checker in check 50, whose read has no `try`; a missing `deploy/compose.yaml` ends both in an earlier check. The new `catch`es of checks 18, 51 and 38 hold the read with the parse, and would file a file they cannot read as "does not parse", with the system's `ENOENT` in the message, as checks 20, 33, 34, 35 and 44 do; check 40 asks first whether the file is there.
- **Where in the file.** The message is Bun's, and names no line of the file: the `line` and `column` its error carries are the checker's own.
- **The 11 YAML files that fail nothing when broken:** the eight issue templates, `deploy/federated/federation.example.yaml`, a plugin's file and a skill's.

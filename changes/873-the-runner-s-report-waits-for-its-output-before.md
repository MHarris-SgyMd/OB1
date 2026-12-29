# 873. The runner's report waits for its output before it exits — `report.ts --json | jq` read a cut document past 64 KiB or so (SMD-5579)

**What changed.**
- **`streamEnded` moves to `dry-run.ts`,** exported. It ends a stream and waits for the end. `live-run.ts` and `report.ts` import it from there, as they import the runner's other shared helpers.
- **`report.ts`'s `Io` gains `outDone`,** and `main` awaits it after it prints the report, before it returns 0. The start block's `Io` moves to an exported `processIo()`, whose `outDone` ends stdout, and the start block is now `process.exit(await main(processIo()))`.
- **`live-run.ts --plan` waits too.** It prints the ticket's Verify items and named ids whole, and neither their count nor their length has a bound (its open runs are one line of ten at most). It lets the bare repository's lock go before it waits (a release is safe twice), so a reader that never reads holds the plan's exit, not a tick's run. `processIo`'s comment now names both callers; neither the tick nor a run calls `outDone`, so a tick's stdout is never ended.
- **Each wait says nothing goes to `out` after it,** and `report.ts`'s that every path printing a report reaches it.
- **`scripts/agent-runner/README.md`** says, under the report, that it waits for its output, so `report.ts --json | jq` reads the whole document, and that `--states` and `--plan` wait the same way.

**The other commands, looked at.** Only `live-run.ts` and `report.ts` print through `stdout.write` or `stderr.write`. `dry-run.ts` (`--json` too), `setup.ts verify`, `probes.ts`, `suites.ts` and every self-check print through `console.log` and `console.error`, which lost nothing in the measurements, though nothing in Bun's documentation promises it. `live-run.ts`'s other output is bounded at its exit:
- its errors go to stderr, a short message each, though some carry git's or Linear's own words whole (a failed fetch's stderr, Linear's errors), which can be a few lines;
- `--help` is two lines;
- a run's lines go out over its minutes, its last few at the exit, and a tick writes to launchd's log file, not a pipe.
`report.ts`'s refusals and `--help` are one line each.

**Why.** `live-run.ts` and `report.ts` print through `process.stdout.write` and end with `process.exit`. On Bun 1.4.3, a process that exits right after a large write into a shell's pipe loses what the pipe hasn't taken, and its exit code stays 0. Measured here, 400,000 bytes then `process.exit` at once, on the Mac and in a Linux container (`oven/bun:1.4.3`, aarch64):

| How it printed | Bytes that reached the reader |
|---|---|
| `process.stdout.write`, into `wc -c` | 131,072 on both |
| `process.stdout.write`, into a reader that sleeps 2 s first | 65,536 on both |
| `process.stderr.write`, into `wc -c` | 65,536 and 131,072 on the Mac (two runs), 196,608 on Linux |
| `report.ts` itself, the wait taken out, into a socket (review pass 2, the Mac) | 8,192 |
| `process.stdout.write`, then the stream's end waited for | 400,000 on both, either reader |
| `console.log`, line by line or in one call | 400,000 on both |
| `console.error` | 400,000 on both |

The cut is the pipe's and its reader's, not Bun's: `report.ts` itself, the wait taken out, gave 131,072 bytes into `wc -c`, 81,920 into `cat` and 65,536 into a reader that sleeps, 64 to 128 KiB on stdout. `report.ts` grows with the runs of 90 days (records are pruned after that). At about 840 bytes a run in `--json` it can be cut from about 78 runs, and the text report, at about 198 a run, from about 330. SMD-5374 PR 2 found this when it cut `live-run.ts --states`, and gave that command the wait; `report.ts` has the same shape and was not touched there.

**Held.**
- `report-check.ts` gains a section of four rows:
  - the report calls `outDone` once, after its output, and returns only once it is done (a stand-in that finishes a turn later);
  - the real `processIo` has the wait and the runner's own directories;
  - the real start (a script that calls `main` with `processIo()` on directories the check makes), with `--no-github --json` on 400 made-up records, through `/bin/sh -c '"$0" "$@" | /bin/cat'`, arrives whole: over 200,000 characters that parse, with 400 reports;
  - the same start through `| head -1` ends, exit 0 as stderr's last line, the reader having read `{`.
  Into the pipes `Bun.spawnSync` makes, nothing is lost even with no wait, so only a shell's pipe holds the fix.
- `live-run-check.ts` gains one row: `--plan --publish` calls `outDone` once, after its last line, with the bare repository free, and returns only once it is done.

Six mutants, each killed on the Mac: `report.ts` without the `await io.outDone?.()`; its `processIo` without `outDone`; `streamEnded` waiting on an empty write's callback instead of the stream's end; `--plan` without the wait; `--plan` calling `outDone` without awaiting it; `--plan` waiting with the bare repository still held. The pipe row's teeth on Linux rest on the container measurement above, which cut the output there too, and CI's Linux run passed every row. The pipe row needs its 400 records, since at 100 it passed with the wait taken out (review pass 1).

**Review passes.** Three passes, two readers each; who read what is in each pass's commit body.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `--plan`'s wait was said to be for its open runs and unreadable records, which `openRunLines` cuts to one line of ten; what has no bound is the ticket's Verify items and named ids | cold-read | 3e7635dba: the reason put right in `live-run.ts`, `live-run-check.ts` and this record |
| 1 | The record gave the cut as 131,072 bytes and the thresholds as 155 and 690 runs; the cut is the pipe's and its reader's (81,920 into `cat`, 65,536 into a reader that sleeps), so about 78 and 330 | run-it | 3e7635dba: the table measured again on the Mac and on Linux, the thresholds, the README's sentence and the row's comment |
| 1 | `streamEnded`'s comment said `console.*` needs no wait, on one measurement | cold-read | 3e7635dba: said as measured, with no promise of Bun's behind it |
| 1 | A comment said the bare repository's lock is released when `main` returns; `--plan` now lets it go before its wait | cold-read | 3e7635dba: says both |
| 1 | The pipe row and the `head -1` row were proven on the Mac alone | cold-read | No change: the Linux container cut the output the same way and ended `head -1` with 0, and CI's Linux run passed both rows |
| 1 | With stdout closed the fixed command printed an `EBADF` stack | run-it | No change: only when another program hands Bun an open file it can't write (perl's `exec`); a plain `>&-` prints nothing. Under "Not taken" |
| 2 | The `\| head -1` row required stderr to be exactly `exit 0`, where `err` may be written after the wait: a warning there failed the row though the command was right | walkthrough | 15a76df7b: the row reads stderr's last line |
| 2 | Output given to `out` after the wait is dropped silently, exit 0, on a pipe, a terminal or a socket, and a new report path that returns before the wait brings the cut back; nothing said either | walkthrough | 15a76df7b: each of the three waits says nothing goes to `out` after it, and `report.ts`'s that every path printing a report reaches it. No row: enforcing it in the stand-ins would add machinery for a rule a comment states |
| 2 | This record said `live-run.ts`'s errors are one line each, cut by `shown`; some carry git's or Linear's words whole | cold-read | 15a76df7b: said as they are |
| 2 | The pipe row's comment gave 300,000 and 86,662 bytes; 333,362 and 85,262 measured | run-it | 15a76df7b: about 333,000 and about 85,000 |
| 2 | Before the change, a socket stdout was cut to 8,192 bytes, which this record didn't say | run-it | 15a76df7b: a line in the table |
| 2 | The pipe row doesn't check the report's exit code | run-it | No change: through the shell's pipe the exit is `cat`'s; the `\| head -1` row reads the report's own |
| 2 | The `--plan` row is held by its stand-in's 5 ms delay, with no row through a real pipe | mutant | No change: the row's comment says why the stand-in finishes a turn later; a real `--plan` needs Linear |
| 3 | This record put Why before What changed and gave a paragraph per pass, against `changes/README.md`'s order and its table alone | cold-read | f390ce760: reordered; each pass's readers are in its commit body |
| 3 | "64 to 192 KiB" took stderr's ceiling; on stdout every measurement fell in 64 to 128 KiB | cold-read | f390ce760: the Changelog, this record, the README, the pipe row's comment and `streamEnded`'s |
| 3 | This record said the runner's commands print through `stdout.write`, and later that only two do | cold-read | f390ce760: said once, of the two |
| 3 | What changed didn't name the README's sentence or the waits' comments | cold-read | f390ce760: both named |
| 3 | `streamEnded`'s comment said a write's own callback came back with the output cut; the callback of the write that carries it waited, 12 runs of 12, and an empty write's after it is what cut it | run-it | f390ce760: said as measured; the end holds every write before it |
| 3 | `process.exitCode` was not weighed: whole, but a reader that leaves early made it exit 1 with an `EPIPE` stack | run-it | f390ce760: under "Not taken" |
| 3 | Four findings answered without a change carried no tag in a commit, where `MAINTAINING.md` tags confirmations too | cold-read | f390ce760: its message carries them |
| 3 | The PR's body still said "one-line errors", and its pass 2 summary didn't match this table | cold-read | The body, edited on GitHub |
| 3 | `walkthrough` fits pass 2's two contributor's-edit findings loosely; `mutant` is closer | cold-read | No change: their tags are in a pushed commit, and the word is one of the five |

**Tidied while the files were open.** `report.ts`'s header says it waits for its output; the `--plan` row's two comments are one; a `catch` that set an already-null value is empty; two comments rewrapped or made plainer. Code with comments dropped is the same, but for that `catch`, and the six mutants are still killed.

**Not taken.**
- **A wait in every command's start block.** Ending stdout after `main` returns would cover every path, but `--self-check`, sent through `main`, prints with `console.log`, and the tick shares `live-run.ts`'s `Io`. A wait where the long output is printed names what it holds.
- **`process.exitCode` in place of `process.exit`, the process left to end on its own.** It gave the whole output, and `report.ts` holds nothing open that would keep it alive, but a reader that leaves early (`| head -1`, or one that never reads) made it exit 1 with an `EPIPE` stack, where the wait exits 0, silently; and any handle a later path left open would hold the exit (review pass 3, measured).
- **Moving the commands to `console.log`.** It lost nothing here, but nothing in Bun's documentation promises it, and `report.ts` masks and joins its output before one write, which `streamEnded` holds whatever the cause.
- **A reader that never reads and never leaves.** It now holds the command where it used to exit having lost its output. `report.ts` takes no lock, and `--plan` lets its lock go before it waits, so such a reader holds nothing else.
- **Quieting a stdout that can't be written.** When another program hands Bun a stdout that is open but not writable (perl's `exec` after a `>&-` leaves a file of its own on descriptor 1), the waited-for end now prints an `EBADF` stack to stderr, exit still 0. Without the wait the process left first, silently. The output is lost either way, and the stack says why, so it stays. A plain `>&-` from a shell prints nothing either way (review pass 1).

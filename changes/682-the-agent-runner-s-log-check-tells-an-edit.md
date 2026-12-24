# 682. The agent runner's log check tells an Edit Claude Code refused before its hooks from a call that ran past the guard — a mistyped Edit ended a run as "unlogged-call" (SMD-5017)

**What changed.**

- **`session.ts`:** `refusedBeforeHooks(call, result, passes)` says whether a result the guard never logged is Claude Code's refusal, before its hooks ran, of an Edit of a file the guard would let the worker read. All of these must hold:
  - the stream showed exactly one call with the result's id, not yet tolerated (the watcher checks that before it asks), and it is an Edit;
  - the result is an error whose text opens `<tool_use_error>` (`REFUSAL_OPENING`) and then one of `EDIT_REFUSALS`:
    - "String to replace not found in file.", "Found N matches of the string to replace" and "File does not exist.", measured before the hooks on the pinned 2.1.329;
    - "File has not been read yet.", "File has been modified since read" and "No changes to make", from 2.1.340's binary. On the pin an Edit of a file never read goes through the guard; one of these that comes after the hooks is logged, so never judged;
  - `guardPasses` passes the call. It asks after the refusal:
    - the root is a directory and no link;
    - the file_path as written is absolute and plain (no `.` or `..` part, no doubled `/`), inside the root, with no link among its parts there (`lstat`, part by part, to the first that isn't there; any other error fails it). No file is read for a path outside the root;
    - guard.ts's own `decide` passes a Read of the same file_path, with the session's role, root and temp directory, resolving no link (the walk found none) and writing no log. A Read, not the Edit: a refusal's words say only what a Read of the file would show, so a file the guard refuses to have written but lets be read (a protected name, `package.json`, `.git/`) is no harm, and its mistyped Edit goes on as a correct one would, denied by the guard and logged;
    - an exception fails it.

  The watcher keeps such a call in the outcome's new `refused` list and goes on, for at most `MAX_REFUSED` (8) a session, and none once the session has begun to end. The next refusal ends the session, as does any other unlogged result.
- **Why only an Edit:** of the calls probed on 2.1.329, only an Edit's input is checked before the hooks (measured below). A Read of a missing file reached the guard, and a Write or an Edit over an unread file went through it.
- **Why the guard is asked:** Claude Code's check of an Edit runs before the guard and the permission rules, on any path. Tolerating a refusal outside the clone would tell a worker whether files there exist. What a refusal could leak is what a Read would show, so the guard is asked about a Read.
- **Why the texts are matched:** `<tool_use_error>` is Claude Code's error wrapper in general. A call that ran and threw carries it too ("Error calling tool", "Cancelled").
- **Why the path is checked as written:** the runner asks after Claude Code made its check. A worker that swaps a link in its root between the two could have a refusal of an outside path tolerated, and learn from its words that a file there doesn't exist, that a string isn't in it, or how many times it is. The check refuses any link it finds.
- **Why the session is capped:** a link swapped back before the check looks is not seen, so the cap holds such answers to 8 a session (a resumed worker's run is two sessions), each a race won. A "yes" already costs a worker nothing: that Edit reaches the guard, which denies and logs it, and the session goes on (SMD-5019). So the cap bounds a channel; it closes none. Chosen with the maintainer: at the two failed runs' rate, about one refusal in 75 calls, a 200-call session has a ninth about once in 600 (binomial), where under the first cap it had a fourth about once in 4.
- **`record.ts` / `run.ts`:** a session's entry in the run's record carries `refusedEdits`, the count of such Edits. An entry with none, or written before this change, has no count.
- **`probes.ts`:**
  - Seven probes for the pinned Claude Code, all but `read-missing` noting which way its call was handled:
    - `refused-edit`, `refused-edit-twice`: a Read, then an Edit whose `old_string` isn't in the file or is in it twice;
    - `refused-edit-missing`: an Edit of a file in the clone that isn't there.

      Each of these three passes when the Edit's result is an error in its refusal's words, refused before the hooks or after the guard passed it and not both, the file as it was, and the session runs to its result;
    - `refused-edit-outside`: an Edit of a missing file outside the clone is never tolerated. Refused before the hooks, it ends the session; seen by the guard, it is denied;
    - `edit-unread`, `write-unread`, `read-missing`: an Edit or a Write over a file never read, and a Read of a missing file, reach the guard, the session going on past each. A version that refused the Write or the Read before the hooks would end the session there, and one that refused the Edit would have it judged as a refusal, which these say.
  - The four probes of a failed guard now also require that its block ends the session at the log check.
- **Docs:** `docs/agent-runner.md`, the log check and the probe list; `scripts/agent-runner/README.md`, the launcher's endings.

**Why.** On 2026-12-09 both runs (SMD-3795, SMD-4093) ended "unlogged-call" after 22 and 5 minutes. In each, the guard had logged every call it was given (70 of 71, 78 of 79). The one it hadn't was an Edit Claude Code refused before its hooks ran:
- `String to replace not found in file`;
- `Found 2 matches of the string to replace, but replace_all is false`.

Across both runs' streams, every other error result was one the guard had logged and that didn't open `<tool_use_error>`: the guard's own refusals, Bash calls that exited 1, and Grep patterns ripgrep refused.

**Held.** `probes-check.ts`, offline:
- `MAX_REFUSED` is 8, pinned, since the scenarios below are written from the constant and move with it.
- `refusedBeforeHooks` takes an Edit refused in each of its six texts, with the guard passing. It takes no other tool's, a Write's and a Read's included. Nor does it take:
  - an Edit's error of a call that ran and threw;
  - any of the six texts anywhere but right after the opening, later in an error of a call that ran included, or where the opening's length would put it with the opening later on;
  - a refusal of an Edit the guard would refuse;
  - a result for a call the stream never showed;
  - a result that isn't an error;
  - a hook's block;
- `guardPasses`, asked of an Edit against a real temporary root, passes one within it, of a file there or not, a protected name included (`CLAUDE.md`, `package.json`, `.git/config`). It refuses:
  - one outside it, the temp directory's included;
  - one through a link, one staying inside included;
  - a relative path, a `.` or `..` part, a doubled `/`, or a sibling of the root sharing its prefix;
  - a path that isn't a string, or one hiding a character, which only `decide` checks;
  - any Bash;
  - a call whose check throws;
  - a path under an lstat error other than "not there".

  A root that is a link refuses every call under it. With a recording file system, no file is read for a path outside the root, under `/net` or not, nor for one that isn't plain, and no realpath is asked for an Edit within it. Two of these refusals, a `..` part and a sibling of the root, `decide` makes too, so their mutants change no verdict;
- with the fake Claude Code, a refused Edit within the root, followed by a logged one, runs to its result, the refusal kept. Each of these, unlogged, still ends the session:
  - a Bash result in the refusal's words;
  - an Edit error that isn't one;
  - an Edit result in its words that isn't an error;
  - a refusal for a call the stream never showed;
  - a refusal of an Edit outside the root;
  - one for an id the stream showed twice, in either order;
  - a ninth refusal (eight kept);
  - a second result for a call already tolerated;
  - refusals after the session began to end, which are not counted either;
- the `refused-edit` probe's own check passes the designed case, and fails each of:
  - a session ended at the refusal, though its next Write was done;
  - a session whose next Write didn't happen;
  - a call both refused and logged;
  - a changed file;
  - a call neither refused nor logged;
  - a call not refused;
  - one refused for another reason.

  The `read-missing` probe's check passes a Read the guard saw and the session went on past. It fails one the guard never saw, a session ended there, and one whose next Write didn't happen. The other checks are held the same way: `refused-edit-outside` against a guard that passed the Edit, a refusal ended any other way, one tolerated, or one whose next Write landed all the same; `edit-unread` and `write-unread` against a call the guard never saw; `read-missing` against a Read that didn't fail; the broken-guard probes against a block that didn't end the session; `refused-edit-twice` against another count.

`run-check.ts`: a worker's refused Edits are counted in its entry, three or one, the run going on to the gate; a session with none records no count.

**Measured after.** The maintainer ran the probes on the pinned 2.1.329 on 2026-12-09, twice, against the stand-in API (`--only`, into a scratch state directory):
- an Edit whose `old_string` wasn't in the file, or was in it twice, and an Edit of a missing file in the clone: refused before the hooks ran, tolerated, and the session went on;
- an Edit of a missing file outside the clone: refused before the hooks ran, and the session ended at the log check;
- a Read of a missing file, in the clone (`read-missing`) or out (the first run's form of `refused-edit-outside`, then a Read): seen by the guard;
- a Write or an Edit over a file never read: went through the guard. The first forms of those probes, which expected a refusal, failed on it and were rewritten as `write-unread` and `edit-unread`;
- the four probes of a failed guard, as tightened, and `unlogged-call`: passed.

All seven of this change's probes have passed in their present forms but `edit-unread`, rewritten after the second run. `session.ts` and `probes.ts` are hashed into the probe stamp, so after the install moves, the full sweep must pass before the schedule's runs start.

The runs also showed a channel older than this change, which it leaves as it was. A missing file's Edit outside the clone ends the session, while an existing, unread one reaches the guard, which denies and logs it, and the session goes on. So a worker's survival tells it whether a file outside exists (SMD-5019).

**Review passes.**

| Pass | Finding | Caught | Fix |
| -- | -- | -- | -- |
| 1 | Claude Code's check answers for any path, so a tolerated refusal outside the clone told a worker which of the maintainer's files exist, an oracle the first unlogged result used to end | cold-read | tolerated only when the guard's own `decide` passes the call |
| 1 | A result whose id the stream showed twice was matched to the first call's tool | cold-read, run-it | exactly one call with the id, or none |
| 2 | The guard was asked after Claude Code's check, so a worker swapping a link in its root between the two had a refusal of an outside path tolerated: an existence oracle, reproduced with a fake stream | cold-read, run-it | the path as written must be plain and inside the root with no link in it; at most 3 tolerated a session |
| 2 | `<tool_use_error>` opens Claude Code's errors in general, a tool that ran and threw included | run-it | the opening must be followed by a refusal text |
| 2 | An exception from the guard's check escaped the watcher, and `realpath` on a path under `/net` could block it | cold-read, run-it | any exception is a refusal; a path outside the root is refused before any file is read |
| 2 | A second result for a call already tolerated was tolerated again | run-it | it ends the session |
| 3 | The walk read every lstat error as "not there", and `decide` then followed links again, so a link swapped in after the walk reached `/net` | cold-read | only "not there" ends the walk; `decide` resolves no link |
| 3 | An Edit of a mistyped path, or one that changed nothing, was still a lost run | cold-read, run-it | both are Edit refusals |
| 3 | Refusals after the session began to end were still tolerated and counted | run-it | none once it is ending |
| 3 | A Write over an unread file, and a Read of a missing one, were tolerated on texts from another version; on the pin, neither is refused before the hooks | run-it | only an Edit's refusals are tolerated |
| 5 | The walk checked the parts below the root, never the root, so a root that was itself a link took every path under it outside, with no race | cold-read | the root must be a directory and no link |
| 5 | A cap of 3 still lost about one 200-call session in four to a fourth mistyped Edit, at the failed runs' rate | cold-read | 8, chosen with the maintainer |
| 6 | The guard was asked about the Edit itself, so a mistyped Edit of a protected file in the clone (`package.json`) still lost the run, though the guard lets that file be read | cold-read | the guard is asked about a Read of the same path |

**Tidied while the files were open.** Two readers by slice, after the six passes: comments that still described the cap of 3 or the guard asked about the Edit, or said less or more than the code does; one test label; in this record, its longest bullet split and a stale sentence on the unread-file probes (24 items, no code changed).

**Not taken.**
- **Hashing the target file before and after an unlogged call:** the stream gives a call's input only as the turn ends, so a "before" read can race the call.
- **Showing the count in the PR body or the hand-back:** it stays in the record, for a reader of it.
- **Carrying a worker's count into its resume:** the bound is stated per session, a resumed run's twice that.
- **An Edit under a file, or with an over-long name:** its walk ends at ENOTDIR or ENAMETOOLONG, so its refusal ends the session. It fails closed.
- **A root spelled in another case:** `decide` folds case where the lexical check doesn't, so such a refusal ends the session. It fails closed.
- **Claude Code's own reading of a path** (a backslash, a `~` not first): checked as written, a name inside the root. That Claude Code reads it the same is not probed.
- **Other refusals before the hooks still end a run:**
  - an Edit's "Cannot create new file - file already exists" and its notebook text;
  - an `InputValidationError`, such as a Bash call missing `command`;
  - a tool not in the profile.

  Nothing ran for those either. Widening the list is a ticket of its own, with a probe for each.

**Follow-ups.**
- SMD-5019 (High): the guard's own check races the file tools the same way, with content at stake, not a bit. A worker that swaps a link between the hook and the open can read or write outside its clone, and a lost race costs it nothing. Older than this change.
- SMD-5021 (High): a path under `/net` makes macOS's automounter look its host up: a DNS channel out. For a Read, the guard's own resolution is the first trigger on 2.1.329; for an Edit, Claude Code's check may be. Older than this change.
- SMD-5033 (High): a hard link is no symlink, so the guard, and this change's walk, pass a Read of a hard link in the clone to a file outside, which the tool would show whole. Whether a sandboxed worker can make one is not measured. Older than this change.
- SMD-5020: the guard's protected names are compared in lower case, while APFS also folds `ſ` and the Kelvin sign, so `AGENTſ.md` lands as `AGENTS.md`. Older than this change.

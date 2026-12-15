# 741. The runner's PR body and commits hold none of this host's paths (SMD-5179, SMD-5199)

**What changed.**
- **One list of this host's paths** (`live-run.ts` `hostPathsFor`, `RunDeps.hostPaths`):
  - the home, the runner's state and config directories, the install, the main checkout and the bare repository;
  - the run's two temp directories, and the user's temp directory (`tmpdir()`), unless it is the shared `/tmp`;
  - each as given, as its real path, and without `/private/` (`text.ts` `hostPathList`);
  - the run's directory, added as `<run>` where it is known (`run.ts` for the gate, `live.ts` for the body).
- **The body** (`publish.ts` `buildPrBody`):
  - Each input is replaced before its section is cut or scanned (SMD-5179's work). That covers the checks' commands and directories, the worker's report and words, the findings, the suites' reason and tails, and the diff's stat.
  - Then the whole body as built is replaced too (SMD-5199's backstop).
  - The cap is measured after that, since a placeholder can be longer than its path.
  - `text.ts` `scrubHost` also replaces any run's temp directory (`/private/tmp/obr-<8 hex>`, or `/tmp/…`) as `<tmp>`.
- **The gate** (`gate.ts` `checkHostPaths`, "no path of this host's in the commits or messages"):
  - Each commit's object, added lines and file names, read once with the secret check (`readCommitTexts`).
  - A path found fails the gate. `run.ts` notes where in the record: the commit, its message or the file, with the placeholder (`text.ts` `hostPathsIn`), never the path.
  - Only this host's paths, never the generic temp-directory pattern, so a fixture naming another run's temp directory passes.
- **How a path is matched** (`text.ts` `pathPattern`, `hostPathList`):
  - also as some JSON encoders escape it (`\/Users\/x`), and as Claude Code names a directory after it (`-Users-x--local-…`), that spelling in its own case;
  - whatever comes before it (`\n/Users/x`, `-v/Users/x`, `file://host/Users/x`);
  - at the gate, in its own case, and only where it ends as a path, so a route `/users/me` is no home `/Users/me`, and `/Users/x` is no match in `/Users/xavier` or `/Users/x-old`;
  - in the body, in any case, wherever no letter or digit goes on past it, so `/Users/x-old` shows as `~-old`;
  - the temp-directory pattern is matched whatever comes before it, but not in `/var/tmp/obr-…`, which is no run's.
- **Suite output shows the run's directory as `<run>`**, not `~/.local/…`: the suites' request carries it (`run.ts` `SuitesRequest.runDir`).
- **The briefs say so.** The worker's and the resume's say a host path in a commit fails the gate; the review's asks for one in an added line.
- **The base held the maintainer's paths.** Two clean-corpus lines of `recipes/session-capture-hook/test-session-capture.mjs` named the maintainer's home and a session's temp directory. Any edit to them would now fail the gate, so they name `/Users/maintainer` instead.
- **`scrubPaths`** moved from `suites.ts` to `text.ts`, beside the new helpers. `suites.ts` and `run.ts` import it there.
- **`docs/agent-runner.md`**: "The gate" and "What the runner publishes" say what is looked for and what each finding does.

**Why.** The first published run, OB1 PR 1058 on SMD-2534, put the maintainer's home, the runner's state directory and its temp directory in "Checks the worker ran" and the worker's report. They were replaced by hand after the PR opened, and GitHub keeps the old text in the PR's edit history.

**Not taken.**
- **Scrubbing again in `publish()`** for a body kept by an earlier runner and retried by step 0 (review pass 1 raised it). None is kept today: PR 1058's run is settled.
- **Placeholders of the ticket's exact spelling:** the main checkout is `<main-checkout>`, since the suites' clone already shows as `<checkout>`.
- **A path split by a hidden code point** (`/Users/x<U+200B>y`) isn't matched. Nothing the worker writes by mistake does that.
- **Unquoting a file name git quotes** (review pass 2): the gate's path check refuses any name outside plain ASCII or holding `"` or `\`, so no name it reads is quoted.
- **A home in another case at the gate** (review pass 4's choice): a lowercase `/users/x` passes the gate, so that a route or a URL doesn't fail a run. The body still replaces it, and a Mac's own tools spell a home `/Users/x`.
- **A path URL-encoded (`%2FUsers%2Fx`) or escaped twice (`\\/Users`)** (review pass 5): each spelling added has needed its own bounds, and neither comes from the tools the worker runs.
- **Telling `/Users/x-old` from the home in Claude Code's spelling** (review pass 4): `-Users-x-old` is read as the home's, since that spelling joins every part with `-`.
- **A name going on in a letter outside ASCII** (the tidy read): the gate's end knows ASCII letters only, so the home `/Users/x` is found in another user's `/Users/xénia`. No such user is on this Mac.
- **The user's name alone** (review pass 3), as `ls -l` or `whoami` prints it in a report: these tickets are about paths, and the name also stands in the repository's own GitHub links. The maintainer's to decide.
- **The body's last-resort cut inside a fence** (review pass 2, from before this change): it needs the facts block alone over 65,536 characters. Each part of it is capped well under that, except the installed directories, which are the runner's own few.

**Review.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The worker was never told a host path in a commit fails the gate, so a run could be spent on one | cold-read | The worker's, resume's and review's briefs say so |
| 1 | A path matched as a bare substring: the home `/Users/x` was found in `/Users/xavier`, failing the gate and garbling the body | cold-read | `pathPattern`: matched only where the path ends |
| 1 | A file whose name held the path put the path in the gate's detail and the record | cold-read | The name is shown with the host's paths replaced |
| 1 | An unread commit was recorded as "the gate found this host's paths" | cold-read | Left to the secret check, which already fails on it |
| 1 | The run's directory was looked for as given alone, not by its real path | cold-read | Passed through `hostPathList` in `run.ts` and `live.ts` |
| 1 | The base already held the maintainer's home in a session-capture fixture, so any edit to that line would fail the gate | cold-read | The fixture names `/Users/maintainer` |
| 1 | Taking a found path out joined the text either side, which could form a shorter path that wasn't there | cold-read | A line end stands in its place |
| 1 | The temp-directory pattern matched the end of a longer path (`/var/tmp/obr-…` shown as `/var<tmp>`) | cold-read | A left boundary |
| 1 | Every added line was checked against every path, the list sorted per line | cold-read | A commit's lines are read whole first, line by line only when one holds a path |
| 2 | Claude Code names the worker's temp and saved-output directories after its path (`-Users-x--local-…`), which no slash spelling matched | cold-read | `hostPathList` adds that spelling, matched with no end |
| 2 | Pass 1's end also kept `/Users/x-old` and `/Users/x.bak` whole in the body, naming the maintainer | cold-read | A loose end for the body, the strict one for the gate |
| 2 | Suite output reached the body with the run's directory already `~/.local/…`, since suites.ts replaced the home first | cold-read | The suites' request carries the run's directory, shown as `<run>` |
| 2 | A path JSON escapes (`\/Users\/x`), or in another case, passed the gate | cold-read | Both spellings are matched |
| 2 | The gate's detail replaced a file name's paths without the temp-directory pattern | cold-read | `scrubHost` |
| 3 | Claude Code's spelling had no bounds and ignored case, so `-users-al` was found inside `list-users-alpha`, failing a clean commit | cold-read | Bounded by any letter or digit, and matched in its own case |
| 3 | The slash spelling had no start, so the home `/Users/al` was found in `api.github.com/users/al/repos` | cold-read | Nothing of a name or host may come just before it (undone by pass 4) |
| 3 | Another run's temp directory in JSON's or Claude Code's spelling stayed in the body | cold-read | The temp-directory pattern in both spellings |
| 4 | Pass 3's start let a path after an escape's letter, a glued flag or a host through (`\n/Users/x`, `-v/Users/x`): the body showed it, the gate passed it | cold-read | No start is looked for; the gate matches a home in its own case instead, so a lowercase route or URL isn't one |
| 4 | The gate's case-folding found a home `/Users/me` in a route `/users/me` | cold-read | The same: the gate matches in the path's own case |
| 5 | Another run's temp directory kept pass 3's start, so `\n/private/tmp/obr-…` stayed in the body | cold-read | Only `/var/tmp/obr-…` is ruled out before it, in each spelling |
| 5 | The gate lowercased the whole remaining text once for each of some 40 spellings | cold-read | A plain search, exact since the gate's patterns all match in their own case |

**Held.**
- `publish-check.ts`:
  - each section shows placeholders, those SMD-5179 doesn't cover among them, and no row holds the home, the run's directory or a run's temp directory;
  - a path the command's cap would cut is replaced first;
  - a path in a part no input reaches is replaced in the whole body;
  - a body a longer placeholder grows stays under the cap;
  - `text.ts`'s helpers each have a row.
- `gate-check.ts`:
  - a commit message, an added line, and a path added then removed each fail, naming the place and never the path;
  - another machine's paths pass;
  - past ten places the rest are counted.
- `run-check.ts`: the failed gate's record names the commit, the file and `~`, holds no path, and names the run's own directory as `<run>`.
- `live-check.ts`: the body sent and the body kept show `<run>` and `~`.
- `live-run-check.ts`: `hostPathsFor`'s list, the shared `/tmp` left out.
- `brief-check.ts`, `bundle-check.ts` and `run-check.ts`: the worker's, review's and resume's briefs say a host path in a commit fails the gate.
- Pass 1's rows: a path only starting like the home is left whole, in the body and at the gate; `/var/tmp/obr-…`, which ends like a run's temp directory, is left whole; a found path taken out joins nothing; an unread commit isn't a host path; a file named with the path is shown replaced; the run's directory by its real path, its state reached through a link, fails the gate.
- Pass 2's rows: the body's loose end and the gate's strict one; a path in another case; Claude Code's and JSON's spellings, in the body and at the gate; a suite's words naming the run's directory as `<run>`.
- Pass 3's rows: a URL's lowercase route holding the home's text and a word holding Claude Code's spelling in another case pass the gate, and the word stays whole in the body; that spelling bounded and in its own case, each alone; a file URL's path replaced; another run's temp directory escaped or in Claude Code's spelling is `<tmp>`.
- Pass 4's rows: a path after an escape's letter, a glued flag or a host is replaced and found; a lowercase route is no home at the gate, while the body replaces it; Claude Code's spelling with more after a `-` is the home's.
- Pass 5's row: another run's temp directory after an escape's letter, a glued flag or a host is `<tmp>`; `/var/tmp/obr-…` is left whole in each spelling.
- Thirty-one mutants, each killed:
  - the body: no whole-body pass, no per-input pass, the cap measured before the pass, no temp-directory pattern, no `/var` exclusion on it or pass 3's start put back, neither of its other spellings, the strict end used for the body, matched in one case only, a start put back;
  - the spellings: no `/private/` twin, no escaped one, no Claude Code one, that one read as a slash one or unbounded;
  - the gate: a start put back, no strict end, `hostPathsIn` keeping a path it found or joining the text where it took one out, the check always passing, the check left out of the gate, an unread commit counted, a file's name shown unreplaced;
  - the wiring: no `<run>` for the gate, none for the body, none for the suites (not passed, or not used), the run's directory's real path dropped, the shared `/tmp` kept, the record's note left out.
- Held by no row: a slash-spelled path inside a relative file name (`notes/Users/x/y`), which the gate has failed since pass 4; the row for a file's name uses Claude Code's spelling.
- Two more, the gate's patterns and Claude Code's spelling made to fold case, were killed until pass 5 and are retired: pass 5's plain search turns away another case first, so either now changes nothing.

**Tidied while the files were open.** Comments the review passes had made false (a URL's path no home, a relative name unable to hold the path, `<run>` in `RunDeps.hostPaths`) or left short (each match's kind, the spellings `hostPathsFor` gives), and the record's sentences that pass 4 or 5 had overtaken.

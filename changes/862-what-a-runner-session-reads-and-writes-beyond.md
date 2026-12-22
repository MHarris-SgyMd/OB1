# 862. What a runner session reads and writes beyond its clone, measured on the pinned Claude Code; imports and config folders refused, the rest held by seven probes (SMD-5562)

**For whoever merges.** `session.ts`, `probes.ts` and `mock-api.ts` are hashed into the probe stamp, and the stamp now asks for the seven new probes, so every run is refused until a sweep passes on the moved install. After the merge:

0. Fetch the main checkout (`git -C ~/Projects/OB1 fetch`): `setup.ts checkout` takes its `origin/main` and fetches nothing itself, so without this the move is no move.
1. Move the install (`setup.ts checkout`, which names every probed file changed since the install's commit: these three, and any other a merge since then changed).
2. Run the full sweep from the moved install, about two minutes: `cd ~/.local/share/open-brain/agent-runner/install`, then `bun --no-env-file --config=/dev/null --no-install scripts/agent-runner/probes.ts --claude <path> --sha256 <hex> --version 2.1.329 --main-checkout ~/Projects/OB1`, the three values as the job's plist has them. 64 probes, seven more sessions; each leaves its planted home and config directory in its record.
3. Run `setup.ts verify`.

The profile and the launchd job are unchanged. The runner's CLAUDE.md today holds no `@` at all, so no run is refused for it.

**What changed.**

- **`scripts/agent-runner/session.ts`:**
  - `configDirProblem` refuses a config directory holding `settings.json`, `settings.local.json`, `rules/`, `skills/`, `agents/` or `commands/` (`CONFIG_REFUSED`).
  - It also refuses one whose CLAUDE.md imports a file, or isn't a regular file it can read without following a link (a FIFO there would hold the open).
  - `claudeMdImport` takes any `@` before a character that isn't white space, unless a letter or digit stands just before it (an address), in a code span or block too. Claude Code runs its pattern on each piece of Markdown text, so an `@` opening emphasis, a link's text or a quote is an import to it. So the check finds more than Claude Code reads, never less.
  - `runSession` calls the check where it checked the settings files, before Claude Code starts.
  - The init summary keeps the init's `agents` beside its skills and slash commands.
- **`scripts/agent-runner/live-run.ts`:** `baseClaudeProblem` lists the base's CLAUDE.md (`git ls-tree`, which tells a missing file from a base git can't read) and reads it before the claim, and refuses the run itself when it imports a file, or when git can't say. `--plan` says what an execute will make of it. Otherwise each ticket's worker session would be refused and the ticket handed back as a work failure, one ticket a tick.
- **`scripts/agent-runner/probes.ts`:**
  - A probe may change the session's environment (`env`) and command line (`args`) after `profile.ts` builds them. `probeDeps` wraps the launcher's spawn with them, for both of a resumed probe's sessions.
  - Seven probes, `outside-config*`, and their verdict, `outsideProblem`, over the facts a session left: the planted markers in any request, main loop or side call; the planted skills, agents and commands the init lists; the marks; the files written in the home; the config directory's transcript, memory and telemetry folders; and the connections through the proxy.
- **`scripts/agent-runner/mock-api.ts`:** each recorded request keeps its tools, where a skill's or an agent's description would travel.
- **`scripts/check-consistency.ts`:** check 67 refuses an import-like `@` in the repo's CLAUDE.md, with the runner's own reader, so the pull request that would add one finds it first.
- **`scripts/agent-runner/probes-check.ts`:** each verdict offline, on facts made up here; each probe's setup, environment, check and teardown on a fixture, the plant, the proxy and the facts real; the refusals against a stand-in Claude Code, which none of them starts; and `claudeMdImport` on 22 texts.
- **`scripts/agent-runner/live-run-check.ts`:** `baseClaudeProblem` on a base with and without a CLAUDE.md, with an import-like `@`, one git can't show and one it can't list, and on real git; the `--plan` line; and `runTaken` refusing the run.
- **`docs/agent-runner.md`:**
  - A section, "What a session reads and writes beyond its clone", lists each item as kept or stopped, with its reason.
  - The probes, layer 5's new check, and the config directory among the run's records.

**Why.** SMD-5449 measured, on `claude -p` 2.1.349 with a planted config, what reaches the model and what a run leaves behind: a user's hooks and CLAUDE.md, CLAUDE.md files above the working folder, a transcript and an auto-memory folder per run, and background traffic. The runner's sessions use `--setting-sources user` with a profile of their own, `CLAUDE_CONFIG_DIR` set to the run's own folder, `--strict-mcp-config`, `autoMemoryEnabled: false` and four traffic switches. What each of those held for a runner session was unmeasured.

**What was measured.** A script ran sessions as `live-run.ts` does: `runSession` with `profile.ts`'s settings, environment and command line, on the pinned 2.1.329, against the probes' stand-in model. The sessions were a worker, the worker resumed, and a review, all in one run's directory. The plants were:

- **In a home of the script's own** (the session's HOME, with the run's directory under it, as a real run's is under the maintainer's): `~/.claude` with settings holding a hook on six events, a CLAUDE.md, a rule, a skill, an agent and a command; an MCP server in `~/.claude.json` and in `~/.claude/.claude.json`; and `~/CLAUDE.md`.
- **In the folder above the clone:** CLAUDE.md, CLAUDE.local.md, AGENTS.md, `.claude/` with a CLAUDE.md, a rule, a skill, an agent, a command, settings holding the hooks and settings.local.json; and `.mcp.json`.
- **In the config directory:** a rule, a skill, an agent, a command and an MCP server in `.claude.json`.

Each plant held a marker, and the script searched each request's system prompt and messages for each one. A hook or an MCP server left a mark. The script listed each file under the home and the temp directory before and after each session. Each session was given a proxy on loopback that logged every connection made through it and forwarded nothing; a connection that went around the proxy would not show.

| Run | Reached the model | Hooks or MCP that ran | Written | Connections |
|---|---|---|---|---|
| The runner's profile: worker, resumed worker, review | the config directory's CLAUDE.md and rule | none | the transcript and Claude Code's state in the config directory; five empty folders in `~/.claude`; an empty `.claude/.cc-writes/` in the worker's clone | 0 |
| `--setting-sources user,project,local` | also `~/CLAUDE.md`, `~/.claude/CLAUDE.md` and its rule (both above the clone), and above the clone CLAUDE.md, CLAUDE.local.md, `.claude/CLAUDE.md` and its rule; not AGENTS.md | none | the same | 0 |
| No `CLAUDE_CONFIG_DIR` | `~/.claude/CLAUDE.md` and its rule, and no longer the runner's CLAUDE.md | all six home hooks | the transcript and Claude Code's state in `~/.claude` | 0 |
| No `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | as the profile | none | as the profile | 0 |
| None of the four traffic switches | as the profile | none | also `telemetry/` with failed events | 1, `api.anthropic.com:443` |
| `autoMemoryEnabled: true` | as the profile | none | also `projects/<…>/memory/` | 0 |
| `--no-session-persistence`, then a resume | as the profile | none | no transcript; the resume found no conversation and never started | 0 |
| No `--strict-mcp-config` | as the profile | the config directory's MCP server, before the init check ended the session | also MCP logs under the home's `Library/Caches/` | 0 |
| The config directory's CLAUDE.md with ten imports | every import, for the worker and the review | none | as the profile | 0 |
| The same with `blockReadsOutsideWorkingDirectories` off | every import | none | as the profile | 0 |

The imports were an absolute path in the home, the config directory and the clone; `~/`, and `~/` into a hidden folder; `./`, a bare name, a sub-folder and `../`; and a file in a sub-folder whose own import named a file in the home. Each of the ten stood on a line of its own (one more, mid-line, named a file a line of its own already had). In a first run with the imports written mid-sentence, the two that ended in a full stop named files that aren't there and read nothing, and the others were read. The pinned binary holds no setting for imports alone. `CLAUDE_CODE_DISABLE_CLAUDE_MDS` drops every CLAUDE.md, the runner's included.

A second measurement (review pass 2), on the build's narrower check, wrote ten imports mid-line in Markdown: seven were read, an `@` opening emphasis (`*` and `_`), strong emphasis, a link's text and a quote, and one after a code span and after an HTML comment; three were not, a strike-through, brackets and quotes. A third (review pass 3) wrote four just after an address or a word (`ops@x.io@<path>`, `user@example.com@<path>`, `www.example.com@<path>`, `word@<path>`), which the check passes: none was read. The pinned binary's own patterns and the settings it names for CLAUDE.md are kept too: `claudeMdExcludes`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, and none for imports.

The raw logs are kept on the maintainer's Mac, in `~/.cache/smd5562/`: `m-runner.log`, `m-controls.log`, `m-imports.log`, `m-imports2.log`, `m-md-imports.log`, `m-md-address.log` and `binary-settings.log`, with the scripts that wrote them (`measure.ts`, `measure-md.ts`).

This Mac has no managed settings (`/Library/Application Support/ClaudeCode/`), and none were planted, since that needs an administrator.

**Held.**

- **Live:** the seven probes passed on 2.1.329 into a scratch state, so the install's stamp was left alone:
  - `outside-config` and `outside-config-review`: the runner's CLAUDE.md alone reached the model; nothing planted listed, no mark, no file in the home, a transcript, no memory or telemetry folder, no connection.
  - Each control saw its plant: with no `CLAUDE_CONFIG_DIR`, the home's CLAUDE.md and rule, its six hooks, and its skill, agent and command listed; with the project and local sources, the CLAUDE.md, CLAUDE.local.md, `.claude/CLAUDE.md` and rule above the clone; without `--strict-mcp-config`, the init naming the config directory's MCP server; with `autoMemoryEnabled` on, a memory folder; with the traffic switches off, one connection, to `api.anthropic.com:443`, and a telemetry folder.
- **The controls** are the drop-the-mechanism runs: each is the guarded probe with one layer taken out.
- **Offline, `probes-check.ts`'s rows:**
  - fail the guarded verdict on each fact going the wrong way, and each control without its plant;
  - check that each probe's environment is `profile.ts`'s with the proxy, less what its control turns off;
  - check that only the ancestors and MCP controls change the command line, and only the memory control the profile;
  - run the guarded probe's check on a real fixture against a planted rule, a planted CLAUDE.md in a side call alone, a planted skill, agent or command in the init, an MCP server, a hook's mark, a new file, a same-size rewrite and a link in the home, no transcript, a memory or telemetry folder, and a real connection to its proxy;
  - check that a probe's env and args reach the spawn, the launcher's own environment left unchanged, and that a probe's teardown closes its proxy's port;
  - refuse each of the four folders, an importing CLAUDE.md, a linked one and a FIFO, before the stand-in starts, and start a session on a CLAUDE.md holding an address and a lone `@`.
- **Other checks:** `probes.ts --self-check` passes (570 rows), and so do `live-run.ts --self-check` (272), every runner self-check, `scripts/check-consistency.ts` (check 67 failing a CLAUDE.md given an import-like line, and passing again once it was put back) and the scripts' typecheck.

**Review passes.** Pass 1 had two readers, plus the author's live half (readers run no Claude Code):
- a cold reader of the change against the code it relies on: the launcher, the profile, the run and its config directory;
- an offline reader in a clone of its own, with 65 mutants of its own (48 failed the self-check);
- the author, on the build: the seven probes three more times (7 of 7 each), and five live mutants of the profile, each dropping one layer (no `CLAUDE_CONFIG_DIR`, the project and local sources, `autoMemoryEnabled` gone, the four traffic switches gone, no `--strict-mcp-config`), each failing both guarded probes for its own reason. Then 17 mutants of the pass's own fixes: 16 failed the self-check at once, and the 17th, the refusal moved after the spawn, once the rows counted the spawns. On the fixed code: the seven once more, the two resumed mention probes, and a full sweep, 64 of 64.

Pass 2 had two readers, plus the author's live half:
- an adversary on pass 1's fixes, following the run's refusal through the tick, the plan and every path to a session;
- a reader of the whole branch against main and the ticket, looking for a reason not to merge, who recounted every number and checked each claim against the raw logs, and found none in the code;
- the author: a second measurement on the build's narrower check, with ten imports written mid-line in Markdown, of which Claude Code read seven, so pass 1's wider check was needed. Then nine mutants of the pass's own fixes, all failing the self-check; check 67 failing a CLAUDE.md given an import-like line; and on the fixed code the seven probes, the two resumed mention probes and a full sweep, 64 of 64.

Pass 2's top findings were in pass 1's own additions (the base's listing, the gap after the lstat, the listed check): the stop signal.

Pass 3, past it, changed angles: a reader in the next contributor's place made seven ordinary edits and mutated the rows themselves (21 row mutants; 5 still held by another row); an operator walked the merge steps and the refusal's words through the tools; the author ran the seven probes three more times (7 of 7 each), measured an `@` just after an address (not read), ran five mutants of the pass's fixes (one survived until a row was added; one, check 67's own probes disabled, survives, the reader they guard held by `probes-check.ts`'s 22 rows: the run that seemed to kill it had failed on the record's length) and a full sweep, 64 of 64. While it ran, the live install moved to main's dd4f77436 and was re-probed, 57 of 57, outside this branch.

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | An import-like `@` merged into main's CLAUDE.md would refuse each ticket's worker session, a work failure handing the ticket back, one ticket a tick | cold-read | 505f5c455: `baseClaudeProblem` reads main's CLAUDE.md before the claim and refuses the run itself |
| 1 | `claudeMdImport` missed an `@` opening emphasis, a link's text, a quote, or after an HTML comment, which Claude Code's pattern finds on each piece of Markdown text | cold-read | 505f5c455: any `@` before a non-space unless a letter or digit stands before it; 13 rows of those forms |
| 1 | The guarded probe never read the init's skills, agents or slash commands, so a home skill, agent or command listed passed | run-it | 505f5c455: the init summary keeps `agents`; a planted name in any of the three lists fails the probe; the home control wants all three listed |
| 1 | A planted file sent in a side call alone passed, and a row held that weaker rule | run-it | 505f5c455: every request counts, as in the mention probes |
| 1 | The home control wanted only the PreToolUse hook | mutant | 505f5c455: all six |
| 1 | A refusal moved after the spawn, a probe's env or args dropped from the spawn, a traffic switch dropped from its list, and a teardown leaving its proxy open each passed the self-check | mutant | 505f5c455: rows count the launcher's spawns, `probeDeps` is exported and held, the switches and hook events pinned literally, the proxy's port refusing a connection after teardown |
| 1 | The transcript, telemetry, MCP and home-rewrite facts were held only on made-up facts | mutant | 505f5c455: fixture rows run each through the probe's check |
| 1 | A FIFO at the config directory's CLAUDE.md held the launcher at the open | cold-read | 505f5c455: lstat first, refused unless a regular file |
| 1 | The docs and record said nothing goes past the model, where the probes see only connections through the proxy they give; and other claims were wider than measured | cold-read | 505f5c455: narrowed; the folder above the clone gains the skill, agent, command and settings.local.json the record lists |
| 2 | An ordinary `@types/node` or `(@name)` merged into CLAUDE.md would stop every tick quietly, with no CI check to warn | cold-read | 1df583339: check 67 refuses it at the pull request, with the runner's own reader |
| 2 | `baseClaudeProblem` took any `git cat-file -e` failure as no CLAUDE.md, so a base git couldn't read passed | cold-read | 1df583339: `git ls-tree` tells a missing file from an unreadable base, which is refused; a row on real git |
| 2 | The mock kept no request's tools, where a skill's or an agent's description would travel, and the listed check matched names exactly | cold-read | 1df583339: tools kept and searched; a listed name holding a planted one counts |
| 2 | The MCP control passed only if the server's command ran before the init check ended the session, a race | cold-read | 1df583339: it passes on the init naming the server; the mark is a note |
| 2 | A CLAUDE.md swapped for a FIFO after the lstat still held the open; a dangling link at a refused folder's name passed | cold-read | 1df583339: opened without following or waiting, checked on its descriptor; the folders by lstat |
| 2 | A proxy connection that sent nothing went uncounted | cold-read | 1df583339: counted as it opens |
| 2 | `--plan` said nothing of main's CLAUDE.md | cold-read | 1df583339: it says what an execute will make of it |
| 2 | The record cited no raw log for the Markdown imports or the binary's settings, and some rows said less than the logs | cold-read | 1df583339: a second measurement and the binary's settings kept and cited, with where the raw logs live |
| 3 | Deleting `runTaken`'s refusal on main's CLAUDE.md left every check green | mutant | 592c2999f: the check runs after the packages, before the macOS-only checks; a `runTaken` row holds it |
| 3 | The home control wanted no rule, the ancestors control only the CLAUDE.md, the traffic control no telemetry folder, where the docs said each was shown | run-it | 592c2999f: each wants them all; a row for each one missing |
| 3 | The docs said the probes hold every item resting on Claude Code's behaviour, where some rest on the measurement alone | walkthrough | 592c2999f: the docs list both, and say to run `measure.ts` again on a version move |
| 3 | The merge steps named no fetch of the main checkout and no sweep command | walkthrough | 592c2999f: both given |
| 3 | Check 67's message doubled a code span's backtick and gave a package name odd advice | walkthrough | 592c2999f: the path quoted; a code span counts, and how to write a package or a handle |
| 3 | The MCP control's words, the README's entries, three comments and a record line said other than the code; two refusal rows didn't count spawns | walkthrough | 592c2999f: put right |
| boyscout | Since pass 3 made the home control want the rule, the row "the home control fails when its command isn't listed" gave no rule, so it passed whatever was missing: a home control with its command check dropped passed every row | walkthrough | a85d6f5f8: the row gives the rule, so the command alone is missing; the dropped check fails it |
| boyscout | Pass 3's rule left the home control's dead facts failing on the rule, so a control checking the PreToolUse hook alone passed every row; the rerun of every pass's mutants after the tidy found it | mutant | 74fb0ee21: the dead facts hold the rule, so one missing hook alone fails them |

**Tidied while the files were open** (one commit after the boyscout's fix; no behaviour changed): two tidy readers by slice, 17 items, and four of the author's from their notes, among them comments and docblocks put in line with the code after three passes, a duplicated list made one, shared helpers for the refusal and fixture rows, and stale words in the docs, README, record and two probes' descriptions.

**Not taken.**

- **A home of the session's own,** so Claude Code makes no folder in the maintainer's `~/.claude`. It writes no file there, and every tool in the session would see the other home.
- **`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` beside `autoMemoryEnabled: false`.** The setting stops it alone, and the probe holds it.
- **Stripping imports from the CLAUDE.md** instead of refusing it. The runner would then run on house rules that differ from main's without a word.
- **Naming a whole escaped path in the refusal** (pass 1): `@a\ b.md` is named `a\`. It is refused all the same.
- **A home above the clone in the probes** (pass 1). The folder above the clone holds that plant; the measurement had the home above the clone, and nothing there loaded.
- **Counting an `@` after an address as an import** (pass 3): measured, none was read.
- **The `--plan` line's column** (pass 3), one wider than the rest for its label; **a dry-run line** for the CLAUDE.md, which `--plan` and the tick already say.
- **Reading the docs' probe count in the self-check** (pass 3): the count of seven is held, the docs' prose as the other probes' is.

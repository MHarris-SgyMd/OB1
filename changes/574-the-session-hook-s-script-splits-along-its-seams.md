# 574. The session hook's script splits along its seams, keeping every export (SMD-4338)

### PR 1: state, the MCP client, config, the secret scan and the claims renewal move to `lib/`

**What changed** (`recipes/session-capture-hook/`, 1.11.1). The first of three PRs, cut before the work began (2026-11-20): PR 1 the narrow modules, which the claims renewal and the secret scan need; PR 2 transcript, episodes and the capture's post; PR 3 the write fan-out and the CLI.
- **Six modules**, each a run of the script's lines moved verbatim, in layers, so no two import each other:
  - `lib/util.mjs`: `sha256`, `clip`, `oneLine`, the uuid pattern and `shownUrl`. It reads neither the environment nor the disk.
  - `lib/state.mjs`: `SELF`, `HOME`, `CONFIG_PATH`, `STATE_BASE`, `STATE_DIR` and `useStateRoot`, and the payload queue: its directories, sweep, claims on payloads, pruning, listing, the log and the session state.
  - `lib/secrets.mjs`: the patterns, the scan, the redaction of a text, its marker and description, and `secretMode`. It imports nothing.
  - `lib/rpc.mjs`: `parseRpcBody`, `CaptureError`, the refusal patterns, `rpc` and its timeout, and a result as text (`textOfResult`, `resultText`).
  - `lib/config.mjs`: the config's shapes and patterns, `endpointOf`, `splitUserinfo`, `loadBrains`, `loadConfig` and the shared model settings.
  - `lib/claims.mjs`: the whole work-claims section, from the token files to `checkClaims`.
- **One line of code changed as it moved:** `SELF`, the file a detached child re-runs and the entry's guard compares with the command line. It lives in `lib/state.mjs`, and the entry sets it at load from its own `import.meta.url` (`useSelf`). So a copy under another name still names itself.
- **The entry file** imports what it still uses, and re-exports each name it exported before: the suite, `scripts/agent-runner/live-run.ts` (`scanForSecrets`), `server-portable/test-thoughts.ts` (`renderSummary`, `headerTickets`, `NOT_TICKETS`) and `db/test-live.ts` (`SECRET_PATTERNS`) import from it unchanged. It goes from 4,385 lines to 3,006.
- **Kept with the summary:** `scanSummary`, `redactEpisode`, `cleanEpisode` and `gateFindings` render or read the summary, so they stay with the episodes and move in PR 2.
- **1.11.1**, in the script and `metadata.json`. The README's step 4 says a copy of the hook copies `lib/` with it. The header comment and `HOOK_VERSION`'s say the hook is the script and its `lib/`. `db/sensitivity.ts`'s comment names `lib/secrets.mjs` as the table it copies.

**Why.** The script was one module of 4,385 lines doing nine jobs. Claims renewal (510 lines) and the secret scan (330) have nothing to do with summarising a session. Every change to either loaded, and every review read, the whole file. Open tickets land in different sections of it: SMD-3656, SMD-4291 and SMD-4292 in the secrets and tickets, SMD-4115 in claims, SMD-2897 and SMD-2759 in config. Found by the 2026-11-14 refactoring review (SMD-1742).

**Held.**
- **The suite** passes, under Bun: its 1,079 assertions unchanged, and one more. The new one runs a copy renamed `ob1-capture.mjs`, its `lib/` beside it: `--version` prints the version, and the hook it prints re-runs the copy. Put back pass 1's bug (`SELF` derived from `lib/`), and that assertion alone fails. The suite cannot run under Node, before this PR or after: its fake brain is `Bun.serve`.
- **Every line in one place:** a script counts the 1.11.0 script's non-blank lines against the split's. Each is in exactly one file, save these: the old imports, `SELF`, the version and two lines of its comment, the `── Config` divider (dropped: `lib/config.mjs` is the config), and two comments reworded ("the hook", where they said "this file" and "this script"). What the split adds: the imports, the `export { … }` lists, each module's header comment, the re-export comment, `SELF`'s comment, `useSelf` and its call.
- **`tsc --checkJs` with `noUnusedLocals`** over the seven files finds no unknown name and no unused import, as it finds none in the 1.11.0 script.
- **The same output before and after,** under Bun 1.4.3, Node 18.20.8 and Node 26.6.0 (the Node runs in a container, the 1.11.0 script beside the split). The commands were `--version`, `--print-hook` (Claude Code, Codex, Stop, `--fan-out`, `--claims`), `--check`, `--dry-run` (an end and a compaction checkpoint, a redacted key in the transcript), `--renew-claims` outside a worktree and in one with a token file, and a flag it does not take. Their stdout, stderr, exit codes and log lines came out byte for byte the same, the version aside.
- `scripts/check-consistency.ts` passes. Its one allowance for the script, a line saying "fork", stays in the entry file.
- `./db/ci-parity.sh` passes.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | `SELF` was derived in `lib/` as its parent's `session-capture.mjs`, so a renamed copy, or one beside a linked `lib/`, failed its own guard: it ran nothing, exit 0, and said nothing | cold read, run-it | e265ce00 |
| 1 | The README's install note said a new script beside an old `lib/` runs old code; it may fail to load instead. It also left out that a copy without `lib/` renews nothing and logs nothing | run-it | e265ce00 |
| 1 | A moved comment in `lib/secrets.mjs` still said "this script's own marker" | cold read | e265ce00 |
| 2 | The changelog said a copy without `lib/` captures nothing; it also renews no claim and copies no write, and says nothing | run-it | d9e6fe03 |
| 2 | The record and `SELF`'s comment named a copy beside a linked `lib/` as a shape that works; its script is pinned while the linked `lib/` moves at every pull. The README now says to copy `lib/`, not link it | run-it | 7867ce77, d9e6fe03 |
| 2 | The record gave the entry 3,001 lines; pass 1's fix made it 3,005 | run-it | d9e6fe03 |
| 3 | The record said every line of 1.11.0 is in one file of the split and one line changed; a divider was dropped and two comments reworded, and it left out the headers and `SELF`'s comment it added | cold read | 74dd76ca |
| 3 | The re-export comment named every export where it lists the moved ones, and left out `db/test-live.ts`; `HOOK_VERSION`'s said an installed hook is a copy; `lib/state.mjs`'s said every module reads `STATE_DIR`; the suite's comment claimed the children, which it does not run | cold read | aa468b4b |
| 3 | `docs/agent-runner.md` said `scanForSecrets` is in `session-capture.mjs`; it is in `lib/secrets.mjs`, exported by the script | cold read | aa468b4b |
| 3 | The record's Not taken said a new script beside an old `lib/` runs old code, as pass 1 fixed in the README | cold read | 74dd76ca |

**Not taken.**
- **`STATE_DIR` read through a function,** as the ticket's third Work item put it. ESM already makes `lib/state.mjs` its one owner: an importer cannot assign an imported binding, and every read of it is live, so a function would add a call and nothing else.
- **A version check across the files.** A new script beside an old `lib/` fails to load or runs old code, and `--version` names the script's version. A version constant in each module, checked at start, would make every release edit every module. The README says to copy the two together instead.
- **`SELF` per entry file.** It lives in `lib/state.mjs`, so two entry files loading one `lib/` in a process would share the last one's. No caller loads two: each hook run is one process, and the importers load one entry. Its comment says so.
- **The suite's split** along the same modules is the ticket's last Work item, now SMD-4534.

### PR 2: transcript parsing, episodes, the model summary and the capture's post move to `lib/`

**What changed** (`recipes/session-capture-hook/`, 1.11.2). The second of three PRs.
- **Five modules**, again runs of the script's lines moved verbatim, layered on PR 1's:
  - `lib/hook.mjs`: `HOOK_VERSION` and `VERSION_RE`, the harnesses' and events' tables (`HARNESS`, `EVENTS` and the lists derived from them, `eventSpec`, `TRIGGERS`) and `checkpointOf`. It imports nothing.
  - `lib/episode.mjs`: `LIMITS`, the empty summary the parsers fill, `stripInjected`, the id patterns and `harvestIds`, the whole Episodes section (the segmenter, tickets, boundaries) and the summary text: `renderSummary`, `headerTickets`, `provenanceOf`, `assistantExcerpt`, and the summary's redaction and gate (`scanSummary`, `redactEpisode`, `cleanEpisode`, `gateFindings`).
  - `lib/transcript.mjs`: the brain tools' names, `sniffHarness`, the Claude Code and Codex parsers and `summariseTranscript`.
  - `lib/model.mjs`: the opt-in model summary: `egressRefusalForModel`, `modelStatusLine` and `modelSummary`.
  - `lib/post.mjs`: the verdict on a capture (`providerMends`, `verdictOf`), `postCapture`, the foreground's `prepare` and the queue's order between runs (`aheadOf`, `newerInFlight`, `landedBefore`, `landedAfter`, `pointerFor`), the child's `postPending`, `detachPost`, and `--check`'s look at one brain (`checkBrain`).
- **Layered below the sections' old order.** Both parsers end in the segmenter. The segmenter reads the parsers' empty summary and id harvest, and the summary text their prompt cleaning. So those three helpers move with the episodes, and the transcript module sits above the episode module. The model summary reads the events' table and the capture's post calls the model, so the tables have a module of their own beneath both.
- **The version's one source is `lib/hook.mjs`**, re-exported by the script, so `--version` names that module's version. The README says so.
- **The entry file** keeps the write fan-out and the CLI (PR 3), and goes from 3,006 lines to 1,352. Every name it exported before is still its own. No code line changed as it moved, the version aside.
- **1.11.2**, in `lib/hook.mjs` and `metadata.json`.

**Why.** PR 1's, for the capture path: transcript parsing, episodes and the model summary are where SMD-3656, SMD-4291, SMD-4292, SMD-2897 and SMD-2759 land.

**Held.**
- **The suite** passes, under Bun: 1,080 assertions, none changed.
- **Every line in one place:** main's script and PR 1's six modules, counted against the split's twelve files. Each non-blank line is in exactly one file, save the import and re-export lines the build rebuilt. What the split adds: the imports, the `export { … }` lists and each new module's header comment. The `── Configuration` divider is dropped: nothing stayed under it. Comment edits: `HOOK_VERSION`'s "this file" became "the script".
- **`tsc --checkJs` with `noUnusedLocals`** over the twelve files finds no unknown name and no unused import.
- **The same output before and after,** main's script and its `lib/` beside the split, under Bun 1.4.3, Node 18.20.8 and Node 26.6.0, by PR 1's commands. Byte for byte the same, the version aside. The Node comparison now refuses a run that wrote no output, since a container that failed to start once compared two empty directories as equal.
- `scripts/check-consistency.ts` passes.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The record gave the segmenter as the reader of `stripInjected`; the summary text (`renderSummary`) reads it, beside the parsers | cold read | 229a4c4f |

**Not taken.**
- **A version check across the files** (PR 1's Not taken), still. `--version` now names `lib/hook.mjs`'s version, so a new script beside an old `lib/` that loads at all reports the old version; the other modules can still differ.

### PR 3: the write fan-out and the command line move to `lib/`

**What changed** (`recipes/session-capture-hook/`, 1.11.3). The last of the three PRs.
- **Two modules**, runs of the script's lines moved verbatim, on top of the other eleven:
  - `lib/writes.mjs`: the whole write fan-out (SMD-3314): `fanOutPlan`, the queue (`enqueueWrite`, `dropCopiesOf`, `queueForget`, `lostForget`, `pendingWrites`), the drain lock, `postWrite`, `drainWrites`, the fan-out hook's run, and `--check`'s look at a brain's write key.
  - `lib/cli.mjs`: the hook JSON printers (`hookJson`, `fanOutHookJson`, `claimsHookJson`), the flags, `main()` and the run for one brain.
- **`shellWord`** joins `lib/util.mjs`. It sat with the hook JSON printers, but the fan-out writes it into the command a lost forget's log line gives, so it sits beneath both.
- **`verdictOf` and `providerMends`** move, verbatim, from `lib/post.mjs` to `lib/rpc.mjs`. They read only `rpc.mjs`'s refusal patterns, and the fan-out keeps or gives up its copies by them as the capture does its payloads. In `post.mjs` the fan-out imported the whole capture path for them.
- **`SELF` starts as the recipe's `session-capture.mjs`** beside `lib/`, not empty. The script still sets it from its own path at load. A module imported without the script, as a suite of `lib/`'s own would import it, printed hooks and would spawn children naming `bun ''`.
- **The script** is now its header, its imports, the re-export of every name it exported before, `useSelf`, and the guard that calls `main()` when it is run as the entry point: 117 lines, from 1,352.
- **1.11.3**, in `lib/hook.mjs` and `metadata.json`. The script's header says its code is `lib/`'s.

**Why.** PR 1's: the write fan-out, like the claims renewal PR 1 moved, has nothing to do with summarising a session, and the CLI's `main()` was the last of the nine jobs still in the one file.

**Held.**
- **The suite** passes, under Bun: 1,081 assertions. The new one imports `lib/cli.mjs` alone, in a process of its own, and holds the hook it prints to the script's path. Put back the empty `SELF`, and that assertion alone fails. Four of the suite's comments, and the version assertion's message, no longer place the version or the code in the script: they name `lib/hook.mjs` and `lib/post.mjs`, and "the hook's own marker" where one said "this script's".
- **Every line in one place:** main's script and its eleven modules, counted against the split's fourteen files. Each non-blank line is in exactly one file, save the import and re-export lines the build rebuilt and three comment edits: the script's header (its code is `lib/`'s), `lib/util.mjs`'s header (it names `shellWord`), and the `── Hook JSON to paste` divider, which `shellWord` no longer sits under: in `lib/cli.mjs` it heads `hookJson`.
- **`tsc --checkJs` with `noUnusedLocals`** over the fourteen files finds no unknown name and no unused import. One import the build first wrote, `landedBefore` into `lib/cli.mjs`, was a word `main()` declares as a local of its own, and is left out.
- **The same output before and after,** main's script and `lib/` beside the split, under Bun 1.4.3, Node 18.20.8 and Node 26.6.0, by PR 1's commands. Byte for byte the same, the version aside, and again after review pass 2's changes. Those commands run little of the fan-out, so review pass 1 ran it against two fake brains, main beside the branch, under Bun:
  - a capture, an edit, a delete and a forget copied by the PostToolUse hook;
  - a refused capture, and a tool that is no write;
  - the second brain away, then back and drained;
  - `--copy-forget` without and with `--yes`, and again;
  - `--print-hook` in each form;
  - `--check` with both brains up, and with one away;
  - a path with a space and a quote.

  Stdout, stderr, exit codes, both logs, the state trees and every request each fake brain received were the same, paths and times aside.
- `scripts/check-consistency.ts` passes. Its one allowance for the script, a line saying "fork" in its header, stays there.

**Review passes.**

| Pass | Finding | Caught | Fix |
| --- | --- | --- | --- |
| 1 | The record said every line moved but the rebuilt imports; three comment edits did not (the script's header, `lib/util.mjs`'s header, the divider) | cold read | aca352bb |
| 1 | The same-output check ran PR 1's commands, little of the fan-out this PR moves; the record now names the review's run of it against two fake brains | run-it | aca352bb |
| 2 | `SELF` started empty, so `lib/` imported without the script printed `bun ''` and would spawn it; a suite of `lib/`'s own (SMD-4534) would meet it | cold read, run-it | d457e094 |
| 2 | `lib/writes.mjs` imported the whole capture path for `verdictOf` and `providerMends`, which read only `lib/rpc.mjs`'s patterns; a capture-only edit to them would have changed the fan-out unseen | cold read | d457e094 |
| 2 | The suite's comments and its version assertion's message named the script as the version's home, and the script's own marker and bookkeeping order | cold read | d457e094 |
| 2 | The record's PR 1 section gave the entry 3,005 lines (3,006 after PR 1's pass 3), and PR 3's put the Hook JSON divider after `shellWord`'s old place, where it is before it | cold read | 01737341 |
| 3 | The suite's new assertion compared the printed hook with an unquoted path, so a checkout whose path has a space failed it | run-it | 7b9c1a94 |
| 3 | `SELF`'s comment said its default is a real file; beside a renamed copy's `lib/` there is none, and that copy's own script sets the path | run-it | 7b9c1a94 |
| 4 | PR 1's pass-2 rows for record fixes cited 7867ce77, which changed the README and `SELF`'s comment; the record changed in d9e6fe03 | cold read | d9469369 |
| 4 | A pass-2 row called a suite of `lib/`'s own the ticket's next step, after the record had moved it to SMD-4534 | cold read | d9469369 |
| 4 | The record said the four suite comments name `lib/` files; one says "the hook's" | cold read | d9469369 |
| 4 | The changelog no longer named the version an upgrader should see | cold read | d9469369 |

**Tidied while the files were open.** After the four review passes, a tidy read of the files the ticket touched moved three things back beside what they document. These are the events table's docblock in `lib/hook.mjs`, `scanForSecrets`'s in `lib/secrets.mjs`, and `payloadSeq` from between `prepare`'s docblock and `prepare` in `lib/post.mjs`. It also dropped two doubled blank lines in `lib/transcript.mjs`. Each was so in 1.11.0. No line's text changed, and the suite and the hook's output are the same.

**Not taken.**
- **`--copy-forget`'s preview in `main()`** (`lib/cli.mjs`). About 90 lines of the fan-out's rules sit there, spelled again (a brain's `writes/` as "reached before", the queue's files read directly), where every other by-hand form hands off to its module. It was so before the split. Moving it is a change of code, not a move: SMD-4533.
- **`UUID_ONLY_RE`** stays in `lib/claims.mjs`, though `--copy-forget` uses it too. It is one line, and `lib/cli.mjs` imports claims anyway; SMD-4533 moves it with the preview.
- **The suite under a path with a space** fails five assertions, before this PR and after: three of the printed hook's shape, which compare with an unquoted path, and two of the fan-out's. Pass 3 found them running the suite from such a path; they are the suite's own: SMD-4532.

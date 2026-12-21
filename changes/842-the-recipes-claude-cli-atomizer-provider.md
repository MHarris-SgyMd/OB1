# 842. The recipes' claude-cli atomizer provider is removed — an agent CLI fed untrusted text is no text provider, and shutting it in rested on the CLI's undocumented internals (SMD-5449)

**What changed:**
- **`recipes/_shared/atomize-text.mjs`** knows two providers, `openrouter` and `anthropic`. A removed one (`codex`, SMD-1251; `claude-cli`) is refused by `assertKnownProvider`, which `assertProviderReady` calls first, naming the providers to use. The header says why both went.
- **`recipes/_shared/claude-cli.mjs`**, the recipes' one spawn of the CLI, is deleted, and with it the shared test's fake-CLI sections.
- **`atomize-packs.mjs`** checks at startup what every call would refuse: a removed or unknown provider and, for a live run, a missing key, the default provider's included (`assertProviderReady`; a dry run needs no key and checks the name alone with `assertKnownProvider`). A run used to fail once a memory and exit 0 with an errors file. pull-gmail.mjs already checks at startup. The re-atomizer, which never offered `claude-cli` (SMD-2140), refuses it as any unknown provider; test-rest-sql [40]'s flag row reads that refusal.
- **Check 59** (`scripts/check-consistency.ts`) no longer exempts a home file: no JavaScript, TypeScript, Python or shell file under `recipes/` may read `CLAUDE_CLI_PATH` or spawn `claude`. Its shapes, probes and non-probes are unchanged. CONTRIBUTING says so.
- **The READMEs** (atomizer, gmail-smart-pull) and the scripts' env lists drop `claude-cli` and `CLAUDE_CLI_PATH`, and say it was removed and why. Two atomize-packs commands in the atomizer README lose the `--provider=` form it refuses. Both recipes' `metadata.json` go to 1.3.0.
- **The version** is a minor: recipes are vendored code, outside the version contract (MAINTAINING.md), and a removal outside it with an upgrade line is a minor.

**Why.** SMD-2140's review pass 3 showed a stand-in CLI seeing `BRAIN_KEY`, `BRAIN_URL` and `OPENROUTER_API_KEY` in its environment, and `.env.local` in its working folder. This PR first shut the spawn in, over six review passes (below), and measured the real CLI, Claude Code 2.1.349, against a stand-in Messages API with planted hooks, MCP server and CLAUDE.md (`~/.cache/smd5449`):

| Flags | Tools in the request | Hooks ran | MCP server started | The planted CLAUDE.md sent |
|---|---|---|---|---|
| `-p` (as the recipes ran it) | twelve: Agent, Bash, Edit, Read, Write and seven more | yes | yes | yes |
| `-p --tools ""` | none | yes | yes | yes |
| … `--strict-mcp-config` | none | yes | no | yes |
| … `--setting-sources ""` | none | no | no | no |

The flags were not enough on their own:
- with no tool, the CLI still read a file the text named as `@path`, before the model ran, mid-mail too, in five forms (absolute, quoted, `../` climbing out, a folder's listing, an image); only `--restricted` or the undocumented `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` kept them out (`probe-p4*.log`, `real-cli-p4.log`);
- each run also left a transcript and an auto-memory folder in the user's config and sent background traffic, until `--no-session-persistence` and two more undocumented switches;
- plain `claude auth status` counted a settings file's `apiKeyHelper` that the shut-in calls never see (`probe-auth2.log`);
- signals, a hung CLI, an inherited ignored signal, a too-old CLI and a startup that could not know the CLI was signed in each needed code of their own: the launcher grew from 162 to 556 lines, held by 82 mutants.

So the shut-in rested on undocumented switches and the CLI's option parsing, which any CLI release could change, with nothing in CI able to run the real CLI to see it. Atomizing is text in, text out; the HTTP providers do it with none of this. The maintainer decided on 2026-12-19 to remove `claude-cli` from every recipe instead; a recipe without an API key to spare has no provider yet; SMD-5443 is filed for a local one. The agent runner keeps its own `claude -p` sessions, which SMD-5561 and SMD-5562 check against these findings.

**Held** (`recipes/_shared/test-atomize-text.mjs` [5] and [8a]): the module knows two providers; `assertProviderReady`, `assertKnownProvider` and `atomizeText` refuse `claude-cli` as removed, naming the two, with no request sent; pull-gmail.mjs (`GMAIL_ATOMIZE_PROVIDER=claude-cli`), atomize-packs.mjs (`--provider claude-cli`, over a real pack, left as it was) and test-atomize.mjs each stop at startup saying so. Check 59 fails a spawn or a read of `CLAUDE_CLI_PATH` anywhere under `recipes/`, its self-probes as before. test-rest-sql [40] reads the re-atomizer's refusal. Six mutants of the removal (`claude-cli` known again, which would send it to OpenRouter; `assertProviderReady` skipping the name; the refusal not naming it; atomize-packs' startup check dropped, or checking a live run's provider name but not its key; pull-gmail's check dropped) are each caught (`~/.cache/smd5449/mut/spec-rm.json`, `run-rm.txt`).

**Review passes.** Passes 1–6 were on the shut-in spawn this PR built and then removed, passes 7 and 8 on the removal. Of passes 1–6, the code most fixes changed is gone (three stand: the minor bump, test-rest-sql [40]'s row, and the README's `--provider` form), and the findings are the Why's.

| Pass | Finding | Caught | Fix |
|---|---|---|---|
| 1 | Each spawn left an empty `projects/<its folder>/memory/` in the CLI's config, one a mail | cold-read | 651f04d4a — `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` on every child |
| 1 | The measurement ran with nonessential traffic off, the recipe's child with it on | cold-read | 651f04d4a — `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` on every child, neither switch overridable |
| 1 | A mail's line echoed into a failing CLI's stderr gave the "update it" message and hid the failure, debug too | run-it | 651f04d4a — commander's line alone, no stdout, a failed exit; debug appends the snippets |
| 1 | Caller arguments passed through, so a later caller could undo the shut-in | cold-read | 651f04d4a — `-p` and `--model <id>` only, the rest refused |
| 1 | A CLI ignoring SIGTERM outlived the timeout, and a recipe's exit orphaned it and its folder | run-it | 651f04d4a — SIGKILL 5 s later; the recipe's exit kills each live CLI and removes its folder |
| 1 | Any `LC_` name passed; names compared in upper case on POSIX; a missing TMPDIR gave a raw error | run-it | 651f04d4a — the locale categories by name, exact names on POSIX, a safe TMPDIR message |
| 1 | Eleven of the reader's mutants survived: the list, case, undefined, the too-old exit code, the timeout, a failed start's folder | mutant | 651f04d4a — `CHILD_ENV_KEYS` pinned and each held (its counts corrected in pass 2) |
| 1 | `bump: patch` for a removal outside the version contract with an upgrade line | cold-read | 651f04d4a — minor, the contract's side said |
| 1 | test-rest-sql [40]'s row passed on the old reason too | cold-read | 651f04d4a — it reads the new words |
| 1 | The docs said all three providers only generate text; the READMEs' "only" list named six of forty-six; the settings' `env` and `model` unsaid | cold-read | 651f04d4a — each says what the code does |
| 1 | The recipes' versions, test-atomize.mjs's env list and atomize-packs' "Shell out" left as they were | cold-read | 651f04d4a — 1.3.0, the variable named, the line corrected |
| 2 | A recipe ended by a signal runs no 'exit' listener: its CLI's folder stayed, and a signal to the recipe alone left the CLI running | run-it | 787e86b28 — SIGINT, SIGTERM and SIGHUP end the live spawns, then are raised again; a recipe's own listener decides |
| 2 | Under node, the CLI's variables set in `.env.local` never reach it | cold-read | 787e86b28 — the READMEs and env lists say to set them in the shell |
| 2 | No atomizer Troubleshooting entry for a CLI that no longer signs in; the credentials table lacked its variables | cold-read | 787e86b28 — both added |
| 2 | The shell's own CLI variables, and managed settings, unsaid | cold-read | 787e86b28 — both READMEs say |
| 2 | Pass 1's timers, live map, hook, a written-into folder, a --settings refusal, --print, -pd and --model=x untested | mutant | 787e86b28 — [6b] and [6c] hold each |
| 2 | checkArgs passed an empty list, two -p and non-strings | run-it | 787e86b28 — an array of strings with exactly one -p or --print |
| 2 | The too-old message missed commander's refusal in colour or with its suggestion line | run-it | 787e86b28 — colour taken out, that one line allowed |
| 3 | pull-gmail's startup check let a `CLAUDE_CLI_ENV` of values or a missing TMPDIR through: each long mail kept whole, exit 0, the mails marked fetched | run-it | fe636a404 — the startup check refuses both; atomize-packs calls it too |
| 3 | Pass 2's SIGHUP listener ended a bun run under nohup that had survived it | run-it | fe636a404 — SIGHUP not listened for; an inherited SIGINT or SIGTERM ignore in Not taken |
| 3 | A relative `CLAUDE_CLI_PATH` that worked before failed, resolved from the new folder | run-it | fe636a404 — resolved from the recipe's folder |
| 3 | The `CLAUDE_CLI_ENV` refusal quoted the bad entry, safe to log, so a pasted value was printed and logged | run-it | fe636a404 — the entry's place and length only |
| 3 | The old four-argument call left its child live with its folder | run-it | fe636a404 — a timeout that is not a number or a prompt that is not a string refused first |
| 3 | After a recipe's own listener kept it running past a Ctrl-C, later spawns had no signal cleanup | cold-read | fe636a404 — the next spawn listens again |
| 3 | The claude-cli setup sat in the codex warning; Setup never named it; the `.env.local` box said the opposite for the CLI's variables | walkthrough | fe636a404 — Setup step 5; the warning to its point; the box names the exception |
| 3 | "Keep the keys only inside `.env.local`" beside "set the token in your shell" | cold-read | fe636a404 — `claude auth login` first; the token only in the terminal running the recipe |
| 3 | `claude auth status` sees the keys and settings the spawn drops | cold-read | fe636a404 — the sanity test, through the spawn, is the check |
| 3 | The Upgrading line left out the shell's gateway and cloud variables and where `CLAUDE_CLI_ENV` goes | cold-read | fe636a404 — both said |
| 3 | gmail-smart-pull's sign-in hint under the wrong error; claude-cli not in its prerequisites | walkthrough | fe636a404 — moved; named |
| 3 | Two atomize-packs commands used the `--provider=` form it refuses (from before this change) | walkthrough | fe636a404 — the space form |
| 4 | With no tool the CLI still read a file the text named as `@path` (five forms, mid-mail too) and sent it to the model | run-it | 1e2d0d82b — `--restricted` and `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`, each measured to keep all five out |
| 4 | The code, READMEs and record said the shut-in CLI had no way to act | cold-read | 1e2d0d82b — file mentions named, with what closes them |
| 4 | A CLI that signed in through what it no longer gets fails every call, and pull-gmail keeps each mail whole | cold-read | 1e2d0d82b — a startup check, `claude auth status` run shut in, no model call |
| 4 | Signal listeners stayed for the process's life; a call a signal ended said "exited with code null" | run-it | 1e2d0d82b — listeners only while a CLI runs; the signal named |
| 4 | The Windows allowlist lacked SystemDrive, ProgramFiles, ProgramData and Git Bash's path | cold-read | 1e2d0d82b — added, fifty names |
| 4 | 500 ms for a stub to start; a miss or a mid-write read crashed the file and left fakes running | run-it | 1e2d0d82b — 2 s and 3 s, records read once they parse, a finally that kills what it started |
| 4 | The README's sign-in check loaded `.env.local`, which the node run never does | run-it | 1e2d0d82b — `bun --no-env-file` |
| 4 | "No background traffic" claimed from runs with a dead proxy | cold-read | 1e2d0d82b — measured with a logging proxy: none with the switch, four without |
| 4 | A CLAUDE.md above the temporary folder unmeasured | cold-read | 1e2d0d82b — measured: kept out with `--setting-sources ""`, reached the model without |
| 4 | A timeout past 2^31 − 1 ms fired at once | cold-read | 1e2d0d82b — refused |
| 4 | atomize-packs' first startup check could be dropped unseen behind the sign-in check | mutant | 1e2d0d82b — a row inside a Claude Code session |
| 5 | The sign-in check ran plain `auth status`, which counts a settings file's `apiKeyHelper` the calls never see | run-it | 8339853ef — `--setting-sources "" --restricted` before the subcommand, measured |
| 5 | A hung `auth status` held startup 30 s, said as an atomize call's timeout | run-it | 8339853ef — 10 s, said as the sign-in check |
| 5 | The comment said an inherited-ignored signal ends the recipe only while a CLI runs | run-it | 8339853ef — at any time once a spawn has run |
| 5 | The README told an `apiKeyHelper` user to name a variable in `CLAUDE_CLI_ENV` | run-it | 8339853ef — `claude auth login`, or an exported, named key |
| 5 | Dropping atomize-packs' sign-in check survived (its row had no pack); the check's timeout, a signal-ended check and the grace untested | mutant | 8339853ef — a row over a real pack, and a row each |
| 6 | The CLI's output was decoded a chunk at a time: a character split between two chunks came back as U+FFFD | run-it | 1cc7502a7 — both streams decoded as UTF-8 across chunks |
| 6 | The sign-in check told a CLI too old for its flags to sign in | cold-read | 1cc7502a7 — told to update |
| 6 | checkArgs quoted a refused argument in a safe-to-log error, mail if a caller passed the prompt in argv | cold-read | 1cc7502a7 — only a flag-shaped argument quoted |
| 6 | --model with a bad id refused as "without an id" | cold-read | 1cc7502a7 — said for what it is |
| 6 | The README's sanity test ran neither startup check | cold-read | 1cc7502a7 — it runs both for claude-cli |
| 6 | Two [8a] rows named no fake CLI, so a startup-order regression would run the real `claude auth status` | cold-read | 1cc7502a7 — a path that holds nothing |
| 6 | The sign-in check knew a timeout by its wording | cold-read | 1cc7502a7 — an error code |
| 6 | README step 5 out of order; Troubleshooting named none of the sign-in check's messages; gmail-smart-pull's options row lagged | cold-read | 1cc7502a7 — reordered; each message an entry; the row lists the startup refusals |
| 7 | atomize-packs with no provider named and no key failed every memory and exited 0 (from before this change) | run-it | 441bbb33c — a live run checks the key at startup |
| 7 | The atomizer's catalog description still offered the Claude CLI; pull-gmail kept a branch only the deleted spawn reached | cold-read | 441bbb33c — said as the head does; the branch dropped |
| 7 | The rebuild dropped the README's `--provider` form fix, and its upgrade line pointed at the checkout, not the user's flag | cold-read | 441bbb33c — restored; the line names the flag to change |
| 8 | The new no-key test cell deleted the keys, so a developer's `recipes/atomizer/.env.local` filled them and the cell made a live call | run-it | 0e0217283 — the keys set empty, which an env file does not overwrite |

**Not taken.**
- Keeping the shut-in spawn for `atomize-packs.mjs`: packs are exported memories, untrusted as mail is, and the shut-in's cost and fragility were the same.
- The shut-in's own Not taken (a process-group kill, `--disable-slash-commands`, `--safe-mode`) went with the code.

**Follow-ups.**
- SMD-5555, a cap on atom count and length, and a check that each atom comes from the input, for both HTTP providers.
- SMD-5561 and SMD-5562, the agent runner's `claude -p` sessions checked against these findings (`@path` reads; settings, hooks and what a session leaves in the config).
- Two the reviewers found that predate this change: SMD-5557, gmail-smart-pull marks mails fetched before its pack is written, so a stopped run loses them; SMD-5558, the atomizer's `.env.example` offers the debug switches in `.env.local`, which `node` never reads into the environment.
- SMD-5556 (a fixed `--system-prompt`) and SMD-5559 (the CLI's config writes) were filed for the shut-in and closed with it.

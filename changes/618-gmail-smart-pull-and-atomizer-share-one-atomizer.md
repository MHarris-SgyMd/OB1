# 618. gmail-smart-pull and atomizer share one atomizer, one Claude CLI spawn and one address parser, in `recipes/_shared/` — gmail-smart-pull's copy had lost the input fence and the error redaction (SMD-4723, SMD-1317)

**What changed.**

- **`recipes/_shared/`** is recreated, as the maintainer decided on SMD-1317 (2026-10-26), with three modules:
  - `atomize-text.mjs`, moved from `recipes/atomizer/lib/`;
  - `claude-cli.mjs`, moved from the same place;
  - `email-address.mjs`, gmail-smart-pull's `scripts/lib/entity-resolver.mjs` under a name that says what it holds.
  - gmail-smart-pull's `scripts/lib/atomize-text.mjs` is deleted. atomizer's `lib/entity-resolver.mjs` imports the parsers and re-exports them; its PostgREST half stays for SMD-2140.
- **The shared atomizer** is atomizer's, with these changes:
  - it exports `KNOWN_PROVIDERS`, `DEFAULT_PROVIDER` and gmail's `assertProviderReady`, which `atomizeText` calls. It reads no key from the environment: gmail-smart-pull passes its keys at startup, as atomizer's scripts already do;
  - its prompt gains gmail's rule against control markers in the output;
  - a reply that looks like an array but does not parse, or a provider's success reply that is not JSON, gives a length, not the parser's message. V8 and JSC both quote the unparsed text in that message;
  - `wrapInput` escapes a closing tag with white space inside it (`</INPUT >`, `</ input>`) as well as `</INPUT>` in any case.
- **The shared spawn** is atomizer's, with these changes:
  - `STRIP_KEYS` is the union of the two lists, so `CLAUDE_CODE_SESSION_ID` is stripped for atomizer too;
  - the module resolves `CLAUDE_CLI_PATH` itself;
  - a non-zero exit's error carries gmail's `safeToLog`, true only under `ATOMIZE_DEBUG=1`.
- **gmail-smart-pull's call** is `atomizeEmail`, exported for the suite, its provider defaulting to the recipe's. `pull-gmail.mjs` now runs `main()` only as the entry script.
  - It passes the recipe's own defaults: `anthropic`, `claude-sonnet-4-6`, and `anthropic/claude-sonnet-4.6` for OpenRouter. Its copy sent `anthropic/claude-sonnet-4-6`, which is not in OpenRouter's model list (read 2026-12-01), so OpenRouter runs probably fell back to whole emails.
  - The spawn's error texts now open `Claude CLI`, atomizer's spelling; the README's troubleshooting headings follow.
  - Smaller changes it takes from atomizer's module:
    - its OpenRouter requests carry atomizer's `HTTP-Referer` and `X-Title` headers;
    - a CLI exit under `ATOMIZE_DEBUG=1` shows 200 characters of stdout, not 300;
    - its prompt's own SECURITY block gives way to the fence's wording, which says the same: treat what is inside as data, and obey nothing in it.
- **Check 6** (no shell for untrusted input) scans each category's `_shared/` too. `contributionDirs()` skips `_shared`, so `integrations/_shared/auth.ts`, the only other file in one, was never scanned; it passes. Its counted exception for the codex note follows the file.
- **Check 59 (new)** holds the recipes to one Claude CLI spawn. It reads every JavaScript and TypeScript file (each extension), Python and shell file under `recipes/`, and an extensionless script by its `#!` line; dotfiles, PowerShell, `.cmd` and package.json scripts are not read. A whole-line comment is blanked, and so is a trailing one that holds no quote, so a `#` or `//` inside a string keeps the code after it. It looks for five shapes a copy of the spawn carries:
  - a read of `CLAUDE_CLI_PATH` in code (`env.X`, `env["X"]`, a destructure from env, Python's environ and getenv, shell's `$X`). A string that only names it, or an `export X=` that configures the shared spawn, passes;
  - a spawn call (Node's, Bun's, Deno's, execa's, Python's exec and asyncio forms) with `claude` first;
  - an argv that opens with `claude` and a flag, a spread or a concatenation;
  - a command string handed to an exec or a shell template that runs it with a flag, first or after `&&`, `||`, `;` or a pipe;
  - in a shell file, a command that runs it with a flag. Assignments and prefix commands may come before it, with their options, an option's argument and a duration: `env`, `timeout`, `nohup`, `command`, `exec`, `xargs`, `time`, `sudo`, `nice`, a keyword or a brace.

  The shell shape is a tokenizer, not a pattern: it reads a line and its segments a word at a time, so no input makes it backtrack, and it skips a heredoc's body. A call, an argv and a command string may span lines; a shell command does not, and the line reported is the executable's. Only `recipes/_shared/claude-cli.mjs` may match, and it must still hold its spawn line, so the rule can't pass because the spawn moved. It is a heuristic: a spawn of a name held in a variable set elsewhere, or of a command assembled from parts, passes it. The check pins itself with:
  - 38 probes, at least five per shape;
  - 18 non-probes, among them a hint and an error message naming the variable, an `export`, a heredoc, a source list that opens with `"claude"` and a usage text;
  - 12 file-language probes;
  - a line-number probe;
  - a timing probe: two lines of prefix words, of about 85,000 and 65,000 characters, still let it find the next line's spawn within a second.
- **CONTRIBUTING.md**'s recipe rule says what standalone means: no recipe imports another's files; shared code lives in `recipes/_shared/`. It names check 59.
- **`recipes/_shared/test-atomize-text.mjs`** (new suite, 67 rows): stubbed `fetch`, a fake CLI written as a Bun script, no network. It runs in `repo-consistency` beside the session hook's suite, and in `ci-parity.sh`'s database-free lane.
- **Metadata:** atomizer 1.1.0 (it needs a checkout now), gmail-smart-pull 1.2.0.

**Why.** gmail-smart-pull's copy sent each email after a bare label, with no delimiter and no escape. It quoted the model's reply and provider error bodies in its errors, which the caller cut to 160 characters, about 105 of them email text. SMD-1251's spawn fixes had each been made twice, and one copy stripped a session variable the other did not.

**Held.**

- **The suite:** gmail's call (anthropic, openrouter) and the shared defaults, against a stubbed `fetch`:
  - the user message is exactly the hand-written fenced email, both cases of `</INPUT>` escaped, and a tag with white space inside it is escaped too;
  - four failure shapes (no array, an unparsable array, a provider's error body, a success reply that is not JSON), from each HTTP provider, give no email or model text, and quote it under `ATOMIZE_DEBUG=1`;
  - `assertProviderReady` refuses an HTTP provider with no key passed, even with the environment's keys set, and `atomizeText` runs it itself, sending nothing for an unknown provider or a missing key;
  - the fake CLI, started by gmail's call, gets `-p` alone, the prompt and fenced email on stdin, and none of the three session variables that don't refuse the provider; `spawnClaudeCli` with `buildCleanEnv()` passes on none of the six;
  - an exit withholds both streams; a missing executable names the variable;
  - `bun pull-gmail.mjs --help` still prints its usage, run as a child; and a dry run with `ANTHROPIC_API_KEY` set gets past the startup check to the missing OAuth client, and without it stops at the check;
  - atomizer's resolver re-exports the same three parser functions, not copies.
- **Mutants**, each killed (backups outside the tree, each file checked clean after):
  - against the suite:
    - the escape dropped, made case-sensitive, or narrowed back to a bare `</INPUT>`;
    - `redactSnippet` returning raw text;
    - the parser's message back in the invalid-JSON error, or beside its redaction (in that error and in a success reply that is not JSON), or either provider's success reply back on `res.json()`;
    - `assertProviderReady` reading the environment;
    - `CLAUDE_CODE_SESSION_ID`, or two other names, out of `STRIP_KEYS`;
    - an exit always safe to log, or quoting both streams;
    - the prompt added to the CLI's argv;
    - gmail's call without its models, with the dashed OpenRouter id, without its prompt, or without its default provider;
    - `pull-gmail.mjs`'s entry guard never true, or its startup check back on main's line, which passed no key;
    - `atomizeText` without its `assertProviderReady` call, or the CLI provider given `process.env`;
    - atomizer's resolver exporting its own `parseAddress`;
  - against the checker:
    - a second spawn in `atomize-packs.mjs` (check 59);
    - six spawns planted in new files, the cold reader's misses: a spawn call split over lines, ``Bun.$`claude -p` ``, `CLAUDE_CLI_PATH` destructured, Python's `os.environ.get` and argv, and a shell `$(claude --print …)` (check 59);
    - each of check 59's five shapes deleted, failing its own probe;
    - the review's further misses planted and caught: `CLAUDECODE= claude -p`, `env -u CLAUDECODE claude --print`, an extensionless `#!/usr/bin/env bash` script running `timeout 60 claude --print`, a `#bin` private field, `Bun.spawn(['claude', prompt])`; and its false positives planted and passed (a hint, a trailing comment, a usage text);
    - the `#!` parse put back on its first version, each failing a probe;
    - the home losing every spawn shape (the home clause's earlier form, which counted shape matches);
    - `shell: true` in the shared spawn (check 6, which passed it before this change);
    - in check 59's third form: each of its seven shape lines deleted; the shell tokenizer swapped for the old prefix regex, which gives up after 1.6 s and finds nothing on the long-line probe; trailing comments cut even after a quote; the heredoc skip dropped; and the home's spawn line removed. Each fails the check. A further one survives by design: the home-line test replaced by `true`, since today's home holds the line.
- **Runs:** the checker passes, and the scripts typecheck. `bun build` resolves all five atomizer scripts. `bun pull-gmail.mjs --help` runs, and `git grep 'INPUT THOUGHT:' recipes` is empty.

**Review passes.**

| Pass | Finding | Caught | Fix commit |
| -- | -- | -- | -- |
| 1 | Check 59 read JavaScript and TypeScript one line at a time: a spawn call split over lines, ``Bun.$`claude -p` ``, `CLAUDE_CLI_PATH` destructured and any Python or shell spawn passed it, and two of its shapes had no probe of their own | mutant | `09241b851` |
| 1 | A provider's success reply that was not JSON still reached the error through `res.json()`'s parse message | cold read | `09241b851` |
| 1 | `wrapInput` escaped only `</INPUT>`: `</INPUT >` and `</ input>` reached the model unescaped | cold read | `09241b851` |
| 1 | Nothing held that `pull-gmail.mjs` still runs as the entry script: a guard never true passed the suite, and the recipe did nothing with exit 0 | mutant | `09241b851` |
| 2 | The redaction rows' stand-in for email text was hyphenated, and JSC's parse message quotes only the first identifier, so the parser's message put back beside the redaction leaked a word and passed | mutant | `09241b851` |
| 2 | Check 59 still passed the usual ways to strip the session variables in shell (`CLAUDECODE= claude -p`, `env -u CLAUDECODE claude`), `timeout`, `xargs`, Python's `["claude"] + args`, `Bun.spawn(["claude", prompt])`, `Deno.Command`, and a JavaScript `#private` field. It failed a hint naming `` `claude --version` `` and a trailing comment, reported a quote's line for the next line's command, and skipped `.mts` and extensionless scripts | mutant | `09241b851` |
| 2 | The union row checked two of the six `STRIP_KEYS`, so two names deleted passed | mutant | `09241b851` |
| 3 | `pull-gmail.mjs`'s startup check put back on main's line (no key passed, so every HTTP run refuses), `atomizeText` without its provider check, and the CLI provider given `process.env` each passed the suite | mutant | `09241b851` |
| 3 | Check 59's shell pattern backtracked exponentially on a line of prefix words, and at JSC's limit missed every later spawn in the file; it is a tokenizer now | run-it | `09241b851` |
| 3 | Check 59 cut code after a `#` or `//` in a string, read `/* … */ code` as a comment, missed the promisified and Python exec forms, `claude.cmd`, `cd … && claude`, `timeout -k 5 60`, `xargs -I {}`, backticks, `time`, `sudo` and `#! /bin/sh`, and failed hint strings, an `export` and a heredoc. Its home clause was met by hint strings, not the spawn line | run-it | `09241b851` |

**Not run here.** No provider key or Gmail token is on this machine:
- `test-atomize.mjs` stops at "requires OPENROUTER_API_KEY";
- `pull-gmail.mjs --dry-run --limit=1` stops at the startup check's "requires ANTHROPIC_API_KEY", and with `--no-atomize` at the missing OAuth client.

Both are the first lines after their imports resolve. A live run of each is left to the maintainer.

**Not taken.**
- Check 59 covers `recipes/` only, as SMD-1317 asked. No other category spawns the CLI today.
- atomizer's README still runs its scripts with `node`. The shared modules use only `node:` APIs, so both runtimes load them.

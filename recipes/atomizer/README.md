# Atomizer

> **In Daemonic Brain (SMD-2140).** The Gmail tools — `audit-gmail-pipeline.mjs`, `backfill-gmail-correspondents.mjs`, `re-atomize-gmail-thought.mjs` and their `lib/` — are clients of the brain's REST core through `rest-client/`, run under Bun with `BRAIN_URL` and a `BRAIN_KEY` (Workflow B). They read and write no table: a correspondent is an entity mention recorded through `record_thought_mentions` (SMD-3339), an atom is captured through `capture_thought` and its whole-body thought removed through `delete_thought`, and the audit's entity figures are `entity_counts` and `list_entities` (SMD-2993). `atomize-packs.mjs` (Workflow A) works on local files and calls no brain.

> Split compound multi-topic thoughts into atomic single-topic thoughts, plus Gmail-specific repair tooling for email ingestion pipelines.

## What It Does

The atomizer takes long, multi-topic text and breaks it into small, self-contained thoughts using an LLM. Atomic thoughts embed better, retrieve more precisely, and compose into higher-signal context packs than whole-body blobs.

This recipe ships two workflows:

1. **Generic pack atomizer (`atomize-packs.mjs`)** — walks local JSON "pack" files of memories from any capture source (Instagram, ChatGPT, X/Twitter, journals, etc.), detects compound memories using lightweight heuristics (sentence count, enumeration, semicolon clauses, conjunction density), and splits each compound into atomic children. Supports three LLM providers: OpenRouter (default), Anthropic API, and Claude CLI.
2. **Gmail re-atomization + audit (`re-atomize-gmail-thought.mjs`, `audit-gmail-pipeline.mjs`, `backfill-gmail-correspondents.mjs`)** — heals a brain's Gmail thoughts where long messages were stored whole-body instead of atomized. Splits the body, captures each atom, records its correspondents as entity mentions, and deletes the original thought, all through the brain's REST core. Comes with an audit that reports scale, metadata completeness, the correspondents' mentions, and a retrieval probe.

The LLM call is [`recipes/_shared/atomize-text.mjs`](../_shared/atomize-text.mjs), with its Claude CLI spawn in [`claude-cli.mjs`](../_shared/claude-cli.mjs) and the From/To/Cc parsing in [`email-address.mjs`](../_shared/email-address.mjs) beside it. [`recipes/gmail-smart-pull`](../gmail-smart-pull/) uses the same three, so run both recipes from a checkout of this repository (SMD-4723, SMD-1317). The shared module's defaults are this recipe's: `openrouter`, with `claude-sonnet-4-5` (Anthropic) or `anthropic/claude-sonnet-4.5` (OpenRouter).

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md)), its REST core reachable at `/api`: that route is off by default (the proxy answers it 404) and on once the operator opts in: add `-f deploy/compose.api-public.yaml` after `-f deploy/compose.yaml` in the stack's `podman compose` command (`SETUP.md`). Then `http://127.0.0.1:8000/api` on its own machine. While it is on, `/api` is reachable wherever `/mcp` is, through a tunnel too; bring the stack up without the file again when the repair is done
- [Bun](https://bun.sh) for the Gmail tools (they import `rest-client/`, which is TypeScript); Node.js 18+ or Bun for `atomize-packs.mjs`
- For the Gmail workflow only: Gmail thoughts in the brain — a thought whose metadata holds a `gmail` object (`thread_id`, `gmail_id`, `from`, `to`, `cc` or `correspondents`, and an atom's `atom_index` / `atom_count`), with the `[Email from X to Y | Subject: ... | <ISO date>]` content prefix. [`recipes/gmail-smart-pull`](../gmail-smart-pull/) writes a pack of such records and captures none; to bring one in, call `capture_thought` with the record's `text` as `content` and its `context.gmail` as `metadata.gmail`. Pass that object, not the record's whole `context`: capture takes only lower-case snake_case metadata keys and refuses one like `sourceType`
- A key for the brain: read scope for the audit and any `--dry-run`, write scope for a live backfill or re-atomization
- An LLM provider — one of:
  - OpenRouter API key (same one from your Open Brain setup) **recommended, default**
  - Anthropic API key (direct)
  - Local `claude` CLI, signed in on its own, for `atomize-packs.mjs` only (the Gmail re-atomizer refuses it: see the warning below). Setup, step 5, says how it runs and how to set it up

> [!WARNING]
> The atomizer used to include a `codex` provider that ran `codex exec --dangerously-bypass-approvals-and-sandbox`. That path was **removed**. The atomizer feeds arbitrary user-controlled memory/email text into the LLM — running a sandbox-bypass agent on untrusted input is a prompt-injection → local-code-execution primitive. Use one of the providers above. The two HTTP APIs (OpenRouter, Anthropic) only generate text. `claude -p` is an agent, which the recipes run shut in: no tools, no settings, none of your keys (Setup, step 5). The Gmail re-atomizer does not offer it, since a mail's text is untrusted; `atomize-packs.mjs` does. If you have an older checkout that still references `--provider=codex`, upgrade.

## Credentials You'll Need

Collect these once. **Keep the keys only inside `recipes/atomizer/.env.local`** (already gitignored via the repo root `.gitignore`); the `claude` CLI's own variables are the exception (Setup, step 5). Do not paste the brain key into notes, a second text editor, chat, or screenshots — a write key writes and deletes thoughts, so treat it like a password.

| Variable | Source | Required? |
|----------|--------|-----------|
| `BRAIN_URL` | The brain's REST core: `http://127.0.0.1:8000/api` on its own machine, once `deploy/compose.api-public.yaml` opens the route (Prerequisites) | required for the Gmail tools |
| `BRAIN_KEY` | A brain key: read for the audit and dry runs, write for live runs | required for the Gmail tools |
| `OPENROUTER_API_KEY` | Same one from your Open Brain setup | required for the default (openrouter) provider |
| `ANTHROPIC_API_KEY` | Anthropic Console | required only with `--provider=anthropic` |
| `SELF_EMAILS` | Optional, comma-separated list of your own addresses — left out of every correspondents set | optional |
| `CLAUDE_CLI_PATH` | A bare path to the `claude` executable; set it in your shell (Setup, step 5) | optional, `--provider claude-cli` |
| `CLAUDE_CLI_ENV` | Names of more variables to pass the `claude` CLI, which gets none of this file's; set it in your shell (Setup, step 5) | optional, `--provider claude-cli` |

## Setup

### 1. Copy this recipe folder

```bash
# From the OB1 repo root:
cd recipes/atomizer
```

Or copy the files into any working directory.

### 2. Install zero dependencies

There's no `npm install` step for this recipe: `atomize-packs.mjs` uses `node:*` modules alone, and the Gmail tools import `rest-client/` from this repository's checkout (run `bun install` in `rest-client/` once).

### 3. Create `.env.local`

Create `recipes/atomizer/.env.local` with your credentials:

```text
BRAIN_URL=http://127.0.0.1:8000/api
BRAIN_KEY=your-brain-key
OPENROUTER_API_KEY=sk-or-v1-your-key
# Optional: comma-separated list of your own addresses, left out of every correspondents set
SELF_EMAILS=you@example.com
```

If you prefer the direct Anthropic API, set `ANTHROPIC_API_KEY` and pass `--provider anthropic` to `atomize-packs.mjs`, or `--provider=anthropic` to the Gmail tools. A `.env.example` template ships alongside this recipe; copy it to `.env.local` and fill in real values.

> [!IMPORTANT]
> `.env.local` is loaded script-relative (via `import.meta.url` → `fileURLToPath`), so you can run the scripts from any working directory — `node recipes/atomizer/test-atomize.mjs`, `node test-atomize.mjs` from the recipe folder, etc. Keys are UPPER_SNAKE_CASE and single-line values only; `process.env` takes precedence over file values. Bun itself loads `.env` and `.env.local` from the directory you run it in into `process.env`, so those beat this folder's file for the Gmail tools: run them from this folder, or as `bun --no-env-file <script>`. None of this reaches the `claude` CLI: its variables go in your shell (step 5).

### 4. Run the sanity test

```bash
node test-atomize.mjs --provider=openrouter
```

Expected: the script prints 2–3 atoms it extracted from a deliberately compound synthetic paragraph. If this fails, nothing else in the recipe will work.

### 5. Using `--provider claude-cli` (optional)

`claude -p` is an agent, so the shared spawn ([`claude-cli.mjs`](../_shared/claude-cli.mjs)) shuts it in (SMD-5449):

- **No tools, settings or files.** `--tools ""` (no built-in tool), `--strict-mcp-config` (no MCP server), `--setting-sources ""` (none of your settings files, so none of their hooks, permission rules, `env`, `model` or CLAUDE.md; managed (policy) settings still apply), `--no-session-persistence` (no transcript of the text under `~/.claude/projects`) and `--restricted` with `CLAUDE_CODE_DISABLE_FILE_MENTIONS` set: with no tool the CLI would still read a file the text names as `@path` and send it to the model, so a memory could name any file you can read.
- **A folder and an environment of its own.** It runs in a new empty temporary folder, removed after, with what the CLI needs to run, the locale, a proxy, `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN` (the whole list is `CHILD_ENV_KEYS` in `claude-cli.mjs`), and `CLAUDE_CODE_DISABLE_AUTO_MEMORY` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set. It gets none of this recipe's keys, not `ANTHROPIC_API_KEY`, and no other variable the CLI reads from your shell (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK` and the like).
- **Stopped with the recipe.** A Ctrl-C or SIGTERM stops the CLI and removes its folder.

The CLI must be run from a standalone terminal, not inside a Claude Code session. It is spawned without a shell, so `CLAUDE_CLI_PATH` is a bare executable path, absolute or relative to the folder you run from (no `~`, no `$VAR`, no flags); on Windows the `claude.exe` from Anthropic's native installer (`irm https://claude.ai/install.ps1 | iex`), since the npm install ships only a `.cmd` shim that cannot be run without a shell. The flags were measured on Claude Code 2.1.349; an older CLI that lacks one exits saying which, and to update it (`claude update`).

So the CLI must be signed in on its own; a live run checks that at startup (`claude auth status` with the environment the CLI runs in, no model call) and stops if it is not:

1. Sign in with `claude auth login` (on macOS it keeps the sign-in in the keychain). Or make a token with `claude setup-token` and export it as `CLAUDE_CODE_OAUTH_TOKEN` in the terminal you run the recipe from. It is a long-lived secret: do not put it in a shell profile that every program reads.
2. A CLI that signs in another way, by `ANTHROPIC_API_KEY` or a gateway's or cloud provider's variables, needs their names in `CLAUDE_CLI_ENV`, comma- or space-separated (`CLAUDE_CLI_ENV=ANTHROPIC_API_KEY`). It takes names, never values.
3. Set `CLAUDE_CLI_PATH`, `CLAUDE_CLI_ENV` and `CLAUDE_CODE_OAUTH_TOKEN` in your shell, not in `.env.local`: the scripts read `.env.local` for their own keys and pass none of it on, and a value there reaches the CLI only when Bun has loaded the file itself (`bun`, run from this folder), never under `node`.
4. Check it with the sanity test, which goes through the same shut-in spawn: `bun --no-env-file test-atomize.mjs --provider=claude-cli` (`--no-env-file` keeps Bun from loading `.env.local`, as `node` does). `claude auth status` in your shell is no check: it sees your keys and settings, which the spawn does not.

## Workflow A — Generic pack atomizer

Use this when you have **pre-import JSON pack files** (arrays of memory objects) from a capture source and want to split compound memories before loading.

### 1. Lay out pack files

```text
data/atomic-memories/standard/
  instagram/
    pack-2025-08.json
    pack-2025-09.json
  chatgpt/
    pack-2025-10.json
```

Each pack is a JSON file whose memory array is either the top-level array or nested under `memories` / `safe_memories`. Each memory object must have `memoryId` and `text`; fields like `importance`, `type`, `tags`, `sensitivity`, `metadata` are preserved on the children.

### 2. Dry run (detect only)

```bash
node atomize-packs.mjs --source instagram --dry-run
```

Prints how many compound memories were detected and shows 3 samples. No files change.

### 3. Live run

```bash
node atomize-packs.mjs --source instagram --provider openrouter --concurrency 4
```

Each compound memory becomes several children with `memoryId = <parent>-split-<index>` and `metadata.atomization = {parent_id, split_index, split_total, provider}`. Pack files are rewritten in place. A sidecar `atomization-report.json` is written next to each pack directory.

### 4. Process everything

```bash
node atomize-packs.mjs --all --provider openrouter --concurrency 4
```

Iterates known sources: instagram, grok, x-twitter, claude, journals, gemini, google-activity, limitless, chatgpt.

### Flags

| Flag | Purpose |
|------|---------|
| `--source <name>` | Process one source |
| `--all` | Process all known sources |
| `--dry-run` | Detect compounds only; no writes |
| `--concurrency <N>` | Parallel LLM calls (default 1, clamps to 4 with a warning if higher) |
| `--data-dir <path>` | Override the pack root (default `./data/atomic-memories`) |
| `--provider <name>` | `openrouter` (default), `anthropic`, or `claude-cli` |

Re-running `atomize-packs.mjs` on the same data is safe: children whose `memoryId` ends in `-split-N` or whose `metadata.atomization.parent_id` is set are skipped on subsequent runs (they are already atomic). By default, `atomization-errors.json` captures only a 60-char preview + fingerprint per failure; set `ATOMIZE_DEBUG_ERRORS=1` to persist full memory text for debugging.

## Workflow B — Gmail re-atomization and audit

Use this when the brain already holds Gmail thoughts and some were stored whole-body (long emails were not split at import time). Each tool reads the Gmail thoughts, not every thought, through `list_thoughts`' `has_metadata` filter (SMD-5432), a thousand a call; the audit and the re-atomizer read the thoughts naming one in `re_atomized_from` too, so they read each atom twice (it holds both keys) and keep it once. So a run's calls follow the mail, not the brain: a call for up to a thousand Gmail thoughts, and at least two for the audit and the re-atomizer (one a key), whether the brain holds 5,600 thoughts or a million. Measured in the core on a laptop at a million thoughts, a whole read takes about 1 ms with 10 Gmail thoughts, 31–38 ms with 5,000 and about 0.5 s with 100,000, against 2.1–2.6 s to page every thought. A brain whose `list_thoughts` predates the filter refuses it as a field it does not know: the tools then read every thought, as they did before, and say so once (one refused call, then 6 at 5,600 thoughts, about 1,000 at a million). That reading is all an older brain changes: the audit also needs `entity_counts` and `list_entities` (SMD-2993), and a live backfill or re-atomization `record_thought_mentions` (SMD-3339), which a brain before them refuses. The audit adds one call per Gmail thought for its author check, about 34 seconds at 5,000.

### 1. Audit what you have

```bash
bun audit-gmail-pipeline.mjs --md > audit.md
```

The report gives the Gmail thoughts and how many are atomized or whole-body, their metadata completeness, the correspondents' mentions recorded under `source:api:gmail-header` by role, the Gmail thoughts with no author recorded, the top correspondents by authored mentions, atom samples, and a retrieval probe. The entity figures are as recorded: the brain keeps one mention per thought and entity, whichever source stated it first and in the first role, so a correspondent another source already holds on a thought is not counted here, and a person in both To and Cc counts once. The no-author figure asks `thought_entities` once per Gmail thought.

### 2. Dry-run re-atomization on one thought

```bash
bun re-atomize-gmail-thought.mjs --id=<thought_id> --dry-run --provider=openrouter
```

Prints the mail's `[Email …]` line and what the atomizer would produce, without writing. The audit's "Whole-body, the oldest" line lists ids to try. `--id` takes a whole-body Gmail thought only: a thought with no `gmail` object, or an atom already split, is refused before the model is asked.

### 3. Live re-atomize one thought

```bash
bun re-atomize-gmail-thought.mjs --id=<thought_id> --provider=openrouter
```

The script:

1. Parses the `[Email from X to Y | Subject: ... | date]` prefix and the body. The prefix ends at its date, an ISO date (`2026-04-20…`, as gmail-smart-pull writes it), so a subject holding `]` stays whole; a prefix with no ISO date ends at its first `]`.
2. Atomizes the body via the selected provider.
3. Captures each atom through `capture_thought`: the prefix tagged `atom N of M`, the old thought's metadata with `gmail.atom_index` / `atom_count` set, trust `ingested`, and a client key derived from the old id and the index.
4. Records each atom's correspondents.
5. Deletes the old whole-body thought through `delete_thought`, audited under your key; its mentions go with it.

An atom carries the time it was captured; the email's date stays in its metadata, and `fetch`'s own `created_at` / `updated_at` are not copied into it. Metadata keys the server writes itself (`type`, `topics`, `trust`, ...), `genre` (the server classifies each atom's own text), and keys capture refuses are left out of the atoms and named in the log.

### 4. Bulk re-atomize

```bash
# Every whole-body Gmail thought with a prefix and a body of >=150 words
bun re-atomize-gmail-thought.mjs --all --provider=openrouter

# Limit the batch
bun re-atomize-gmail-thought.mjs --all --limit=50 --provider=openrouter

# Tighter body cut-off
bun re-atomize-gmail-thought.mjs --all --min-words=300 --provider=openrouter
```

> [!NOTE]
> `--all` reads the Gmail thoughts once and then chooses, oldest first. A whole-body thought an earlier run captured every atom of is finished (no model call, so outside the cap). One an earlier run stopped inside is left out, and named in one line. A mail an earlier model call left whole is left out too: the live run marked it, `atomize_kept_whole` in its metadata with the reason — `one_atom` (the model kept it whole), `over_cap` (it answered more than 50 atoms) or `failed` (the call failed) — and `--retry-kept` asks again of every marked mail. `--id` asks again of a marked mail by itself, and says the mark. Of the rest it takes those with a prefix and enough body words, up to `--limit` (1000 when unset); a thought too short to split takes no place. If more follow, the script says so after the walk, with `--limit` or without — re-run until it stops saying it. A live run asks the brain first whether the key may write (and update a thought, for the mark), and stops before anything is tried if not. Three model failures in a row stop the run as a setup fault (a revoked key, a provider down): those three mails are marked, and `--retry-kept` asks again once it is fixed.
>
> Each atom records whose mail it was cut from (`re_atomized_from_actor`, the old thought's actor), since it is captured under your key. Only the re-atomizer's own atoms count as an earlier run's: each carries the client key the core recorded at its capture, which a capture-only key cannot send. A mail that other thoughts name in `re_atomized_from` without that key — atoms of the PostgREST script this replaced, which wrote no key, or another key's — is left out and named, by the run and by the audit; nothing splits or deletes it over them. Look at them (`fetch` takes their ids): if they are an older run's whole set, delete the whole-body mail yourself; if not, delete them, and the next run splits the mail.
>
> **Exit codes,** for a loop that calls the re-atomizer: 0, nothing left — every target done, shown, gone already, too short or marked; 1, a setup fault — a flag, the key, the brain unreachable at the start, a `403` or three model failures in a row mid-run — fix it, then re-run; 2, some target failed (a capture, a delete), was left out (an incomplete set, thoughts of unknown origin), or `--id` named no whole-body Gmail thought — the lines above the summary say which; 3, the run went well and more mails follow past the cap — re-run. The backfill exits 2 when some sets were not recorded and 1 on a setup fault or a `403`; the audit exits 1 when it could not finish. A count flag takes digits only, `--since` a real ISO date (a time with its zone), and `--retry-kept` goes with `--all`: anything else is refused before the walk.

**Partial-failure recovery.**

> [!CAUTION]
> A re-atomization is several calls, not one transaction, and the whole-body thought is deleted only after every atom is captured. A stop mid-run leaves the old thought and some atoms (each names it in `re_atomized_from`); the audit counts these under `re_atomizations_not_finished`, split into a whole set (re-run) and an incomplete one (delete its atoms first). Re-run the same command:
>
> - If the earlier run captured its whole set, the re-run finishes it — records the atoms' correspondents, then deletes the old thought — without asking the model again, so no second cut is mixed in.
> - If it stopped between captures, `--id` keeps the old thought and names the atoms it found, and `--all` names the thought and leaves it out. Delete those atoms, not the old thought (it may be the only whole copy of the text), then re-run.
> - If a capture lands on another thought (another run's atom, or the same text under another key), the run stops before its delete and says so; a re-run says what is left. A delete that finds the thought gone (another run finished it) is done.
>
> A thought other thoughts cite is not deleted (the brain's citation rule): the run says so and keeps the atoms; `detach_citations` is yours to pass once you have looked.
>
> To delete an atom by its id through the REST core with your write key (or `delete_thought` from an MCP client), run these from this folder: the key goes to curl on its standard input, not its command line, where other users of the machine could see it in `ps`:
>
> ```bash
> BRAIN_URL=$(sed -n 's/^BRAIN_URL=//p' .env.local); BRAIN_KEY=$(sed -n 's/^BRAIN_KEY=//p' .env.local)   # the two alone, not exported
> printf 'x-brain-key: %s\n' "$BRAIN_KEY" | curl -X DELETE -H @- "$BRAIN_URL/v1/thoughts/<atom id>"
> # a cited whole-body thought, once you have looked at what cites it:
> printf 'x-brain-key: %s\n' "$BRAIN_KEY" | curl -X DELETE -H @- "$BRAIN_URL/v1/thoughts/<thought id>?detach_citations=true"
> ```

### 5. Backfill correspondents

Useful after an import that recorded no correspondents, or when you add new `SELF_EMAILS` entries. A run after adding your own address withdraws you from every mail you are on, and each thought extraction had already run on goes back to extraction: one model call each, so on a mailbox nearly every Gmail thought.

```bash
# Preview
bun backfill-gmail-correspondents.mjs --dry-run

# Live
bun backfill-gmail-correspondents.mjs

# Only thoughts captured on or after a date (the brain's created_at, not the mail's date)
bun backfill-gmail-correspondents.mjs --since=2026-04-20
```

For each Gmail thought the script states its From / To / Cc set through `record_thought_mentions` under the source `gmail-header`: each correspondent named by their address, lower-cased (by display name only when the header gives no address: the maintainer's decision of 2026-12-13, so one person stays whole and two namesakes with addresses stay apart; two names that differ only in `-`, `_`, `/`, `\` or `#`, addresses too, are one entity, as the brain folds those; and a display name with no address joins whatever entity of that name the brain holds already, someone else's included), in the first role stated, never an address in `SELF_EMAILS`, never a name the brain refuses (one with no letter, a control character, an unpaired surrogate, or over 200 characters), at most 200 a thought. The same set again writes nothing, so a re-run is safe and needs no pre-check; a smaller set withdraws the rest, and an empty one — mail to yourself once `SELF_EMAILS` names you — withdraws them all.

A thought another write holds (`THOUGHT_MENTIONS_BUSY`) is asked once more after a second; one deleted while the run walks is counted as gone, not an error; a live run asks first whether the key may write, and a `403` stops it. The report counts the sets recorded and unchanged, the mentions added and removed, the names the brain's entity gate refused, and the thoughts sent back for re-extraction (one a withdrawal touched, once extraction had run on it). On 5,000 Gmail thoughts a live run took about 150 seconds, and a re-run 77–166.

### 6. Re-audit

```bash
bun audit-gmail-pipeline.mjs --md > audit-after.md
```

Diff against your first audit to confirm: atomized count went up, whole-body count went down, no re-atomization is left unfinished, no Gmail thought lacks an author but your own mail (its author, in `SELF_EMAILS`, is left out by design), and the retrieval probe still matches.

## Expected Outcome

After a successful `atomize-packs.mjs --all` run on a realistic pack corpus:

- A per-source `atomization-report.json` with fields like `{source, total_memories, compound_detected, splits_generated, net_change, errors, timestamp}`.
- Pack files rewritten so long multi-topic entries are replaced by 2–14 atomic children.
- Errors collected into `atomization-errors.json` per source; halt triggers if failure rate exceeds 2% across a 100-memory window.

After a Gmail re-atomization + audit cycle, an actual run over a 350-thought STARRED inbox produced (upstream's run, before this recipe became a client of the REST core; reply edges are gone since):

- 94 of 350 Gmail thoughts atomized (~27%), the rest short enough to stay whole-body.
- 100% author-edge coverage after `backfill-gmail-correspondents.mjs`.
- 144 `replies_to` edges built (47 legitimately skipped because their parent thread root lives outside the imported corpus).
- Entity-keyed retrieval probe (all thoughts authored by the top correspondent) matched the edge count exactly.
- Marketing emails atomized cleanly into 9-atom sequences — coherent atoms, but probably wasted compute; see Troubleshooting.

## Troubleshooting

### `atomizeText: claude-cli cannot be invoked from inside a Claude Code session`

The Claude CLI refuses to run when it detects it's already inside a Claude Code session. Fix with one of:

- Run the script from a separate terminal window (not via Claude Code's tool interface).
- Use `--provider=openrouter` or `--provider=anthropic` — pure HTTP, no CLI at all. OpenRouter is the default; these two are the only providers the Gmail re-atomizer offers.

> [!NOTE]
> Earlier versions of this recipe supported `--provider=codex` as the nested-Claude-Code workaround. That provider was removed after code review flagged it as a prompt-injection → local-code-execution primitive: the atomizer feeds arbitrary user-controlled email/memory text into a sandbox-bypassed agent. Use `openrouter` or `anthropic` instead.

### `the claude CLI is not signed in on its own`, or `Claude CLI exited with code 1`, with `--provider claude-cli`

The CLI runs with none of your settings files and none of this recipe's keys (Setup, step 5), so it must be signed in on its own. A live run, and the sanity test, check that at startup.

- **`the claude CLI is not signed in on its own`.** Sign it in with `claude auth login`. A CLI that worked through `ANTHROPIC_API_KEY` or a gateway's variables needs `CLAUDE_CLI_ENV` naming them, set in your shell; one that worked through a settings file's `apiKeyHelper` or `env` block needs `claude auth login`, or its key exported in your shell and named there. `claude auth status` in your shell is no check: it sees your keys and settings, which the spawn does not. `bun --no-env-file test-atomize.mjs --provider=claude-cli` from this folder is.
- **`the claude CLI does not know …`, or a call's `it does not know …, one of the flags that shut it in`.** The CLI is older than those flags: `claude update`.
- **`the claude-cli sign-in check: claude auth status did not answer`.** Run `claude auth status` yourself to see what it waits for.
- **`Claude CLI exited with code 1`** on a call. `ATOMIZE_DEBUG=1` shows the CLI's own message.

### `no JSON array found in LLM response`

The model returned prose, markdown fences, or a refusal instead of a JSON array. Options:

- Retry (transient prompt-drift is the most common cause).
- Lower concurrency: `--concurrency 1` avoids rate-limit slicing.
- Pick a more instruction-obedient model — on OpenRouter, `anthropic/claude-sonnet-4.5` works reliably; lighter models may drift into commentary.

### Atomization fires on low-signal content (marketing emails)

`re-atomize-gmail-thought.mjs` splits any body ≥ `--min-words` words regardless of sender. A marketing email with 9 paragraphs becomes 9 atoms, each of which later gets embedded and stored. Mitigations:

- Raise `--min-words=300` (or higher) to skip shorter promo blasts.
- Choose the targets yourself: run `--all --dry-run`, leave out the senders you don't want split (`noreply`, known marketing senders), and pass the rest one `--id` at a time.
- Accept the churn and remove low-value marketing atoms later through `delete_thought`.

### A REST refusal (`401`, `403`, `REFUSED_…`)

The Gmail tools say each refusal by its operation, status, code and fixed words — the problem, the metadata key, an input's path — never a value, the key or `BRAIN_URL`. A live run with a read key stops before it tries anything, naming the operations the key may not call; a `403` later stops the run at once; `401` is a key the brain does not hold. A `404` with no code, a `404 NO_ROUTE` or a `405` is a route nothing serves there: `/api` is off (Prerequisites), or `BRAIN_URL` does not end in `/api` (not `/api/v1`, not `/mcp`); the line says so. `BRAIN_URL` over plain `http` to a host that is not this machine draws a warning on stderr: the key would cross the network unencrypted. A capture refused for its metadata names the key it refused; the re-atomizer leaves out the server's own keys before it captures.

### Failure rate halted the run

`atomize-packs.mjs` halts if more than 2% of the last 100 memories failed. Inspect `atomization-errors.json` in the affected source folder — typical causes are (a) your provider hit a rate cap, (b) the CLI binary path is wrong or the CLI is not signed in on its own (see `Claude CLI exited with code 1` above), or (c) the prompt is being blocked by a content filter on certain memory texts. Fix the root cause and rerun; the script is idempotent — memories whose `memoryId` already ends in `-split-N` or that carry `metadata.atomization.parent_id` are skipped on re-run, so re-splitting the same pack is safe.

### Error log / response-body contains sensitive content

Error-path logging now redacts sensitive payloads by default:

- `atomize-text.mjs` gives raw model output and a provider's error body in thrown errors only as a length (its first 120 characters via `ATOMIZE_DEBUG=1`; a Claude CLI exit then shows up to 500 characters of stderr and 200 of stdout). That includes a reply that looks like an array but does not parse, and a provider's success reply that is not JSON: the parser's own message quotes the text, so it is left out.
- `atomization-errors.json` persists only a 60-char preview + fingerprint per failure (full memory text via `ATOMIZE_DEBUG_ERRORS=1`).
- The Gmail tools log a thought by its id, and a refusal by its operation, status, code and fixed words, never the key, `BRAIN_URL` or a value. Some output is the mail's own: the audit prints the top correspondents' addresses, the first 240 characters of sample atoms, and the label names; a re-atomizer `--dry-run` prints each target's `[Email from … to … | Subject: …]` line and previews its first atoms' text. Keep those reports where you keep the mail.

Flip each flag on only when actively debugging, then clear it.

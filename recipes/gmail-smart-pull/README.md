# Gmail Smart Pull

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@alanshurafa](https://github.com/alanshurafa)**

<!-- markdownlint-disable MD013 -->

> Pull emails from Gmail into a Daemonic Brain pack with local sensitivity routing, engagement filtering, contact-based relationship tiers, and LLM atomization of long messages.

This recipe complements [`recipes/email-history-import/`](../email-history-import/). Where `email-history-import` is a one-email-one-thought onboarding path, `gmail-smart-pull` is for users who already have enough email to need careful filtering, routing, and splitting before ingest.

## What It Does

1. Fetches emails from the Gmail API (read-only scope) by label and time window.
2. Strips quoted replies, signatures, and auto-generated noise.
3. Applies an **engagement filter**: only threads where you've sent at least one message are kept. Override labels (e.g. `STARRED`, `IMPORTANT`) bypass the filter so you don't lose inbound-only items you explicitly flagged.
4. Classifies each message against a **relationship tier** (`contact` / `known` / `unknown`) using a contacts cache file.
5. Runs a **local sensitivity detector** over each message body. Output tiers: `standard`, `personal`, `restricted`.
6. **Atomizes** long messages (default: >= 150 words) via an LLM so each atomic idea becomes its own thought.
7. Captures **RFC 2822 threading headers** (`Message-ID`, `In-Reply-To`, `References`) so replies-to edges can be built offline by a follow-up job.
8. Parses **structured correspondents** (From/To/Cc into `{ name, email }` arrays) once at pull time so a downstream entity-resolver can upsert them as first-class entities without re-splitting headers.
9. Emits a **pack file** (JSON) that your Daemonic Brain ingest pipeline can read.

The recipe does **not** ingest into Supabase itself. It produces a pack that a downstream importer consumes. That separation keeps this recipe portable across Open Brain deployments with different ingest paths.

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- Bun 1.4+ (the repository pins 1.4.3), run from a checkout of this repository: the sensitivity tagger imports the brain's own patterns from `db/sensitivity.ts`, TypeScript that Node 18 cannot load (SMD-4721)
- Google Cloud project with the Gmail API enabled and an OAuth 2.0 Desktop-app client
- One LLM provider for atomization: Anthropic API key OR OpenRouter API key, or the `claude` CLI signed in on its own (`--atomize-provider=claude-cli`; see Provider selection)
- (Optional, recommended) A companion ingest pipeline that can read the pack format described in [Expected Outcome](#expected-outcome) below — the pack is designed to flow into a fingerprint-dedup + sensitivity-gate pipeline. See [content-fingerprint-dedup recipe](../../recipes/content-fingerprint-dedup/) for the dedup convention.

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
GMAIL SMART PULL -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR OPEN BRAIN SETUP
  Project URL:                ____________
  OpenRouter or Anthropic key:____________

GENERATED DURING SETUP
  Google Cloud Project ID:    ____________
  Gmail OAuth Client ID:      ____________.apps.googleusercontent.com
  Gmail OAuth Client Secret:  ____________
  Gmail account (login hint): ____________@____________
  Contacts cache file path:   ____________

--------------------------------------
```

> [!NOTE]
> This recipe does **not** need your brain's database credentials. The puller emits a pack file; only your downstream ingest pipeline needs them, and it should read them from environment variables or a secret manager — never from a plaintext tracker.

## Steps

### 1. Create the Gmail OAuth client

1. Go to <https://console.cloud.google.com/apis/credentials>.
2. Create (or select) a project.
3. Enable the Gmail API: <https://console.cloud.google.com/apis/library/gmail.googleapis.com>.
4. Configure the OAuth consent screen. User type "External" is fine for personal use — add your own Google account as a test user so you don't have to submit the app for verification.
5. Credentials → Create Credentials → OAuth client ID → **Application type: Desktop app** → name it (e.g. "Daemonic Brain Gmail Smart Pull") → Create.
6. Copy the client id and client secret; you'll set them as env vars below.

> [!IMPORTANT]
> The OAuth client must be type **Desktop app**. The recipe runs a local HTTP server on `http://localhost:3847/callback` to catch the redirect; web-app clients won't work. The server listens on the loopback addresses alone: 127.0.0.1, and `[::1]` where the machine has it, since a browser may try `localhost` there first. Only Google's redirect, carrying back the random `state` the consent URL sent, ends its wait: any other request there gets a 400 (SMD-3406).

### 2. Set environment variables

```bash
# Required
export GMAIL_OAUTH_CLIENT_ID="<your-desktop-app-client-id>"
export GMAIL_OAUTH_CLIENT_SECRET="<your-client-secret>"

# Recommended: prefill the consent screen with the account you want to pull
export GMAIL_LOGIN_HINT="you@yourdomain.com"

# One LLM provider for atomization
export ANTHROPIC_API_KEY="sk-ant-..."
# OR
export OPENROUTER_API_KEY="sk-or-v1-..."
```

On Windows, set them with `setx` or in your shell profile. The recipe never reads OAuth credentials from disk unless you explicitly choose the `credentials.json` fallback.

### 3. First-run authorization

From the recipe folder:

```bash
cd recipes/gmail-smart-pull
bun scripts/pull-gmail.mjs --list-labels
```

A browser window opens to Google's consent screen. Grant Gmail **read-only** access (that's the only scope the script requests). After authorizing you're redirected to `http://localhost:3847/callback` where the script catches the code and writes `scripts/pull-gmail/token.json` (gitignored). Expected output: your Gmail labels. That proves auth works.

If the browser doesn't open, copy the URL the script prints and paste it manually.

### 4. Dry-run the puller

```bash
bun scripts/pull-gmail.mjs --labels=STARRED --window=30d --limit=5 --dry-run
```

`--dry-run` fetches and parses but writes nothing — safe for previewing. You'll see the pack stats and a sample record on stdout. It does run the atomizer, so the provider's key (`ANTHROPIC_API_KEY` by default) must be set, or pass `--no-atomize` to preview without it.

### 5. Real run — emit a pack

```bash
bun scripts/pull-gmail.mjs --labels=STARRED --window=30d --limit=5
```

This writes:

- Pack file → `data/local-export/gmail/runs/<ISO-timestamp>.json`
- Append-only state logs → `data/gmail-state/{fetched,extracted,errors}.jsonl`

Incremental reruns read `fetched.jsonl` to skip already-seen Gmail IDs.

### 6. (Optional) Install the migrations

```bash
cd recipes/gmail-smart-pull
psql "$SUPABASE_DB_URL" -f sql/001_merge_thought_metadata.sql
psql "$SUPABASE_DB_URL" -f sql/002_entities_canonical_email.sql
```

The first adds a helper RPC for targeted metadata backfills. The second adds `canonical_email` to an existing `public.entities` table so the structured correspondents the pack carries can be upserted as first-class entities by a later job. Both migrations are idempotent (`CREATE OR REPLACE`, `IF NOT EXISTS`) and do not drop or rename existing columns.

> [!NOTE]
> The second migration assumes a `public.entities` table already exists. If your deployment doesn't have one yet, pair this recipe with an entities-schema contribution under `schemas/` first.

### 7. Feed the pack into your ingest pipeline

The pack file is the handoff. Your ingest pipeline (whatever it is — a `supabase-js` script, an Edge Function, a batch job) reads the pack and performs fingerprint dedup, sensitivity-gated routing, optional enrichment, and `upsert` into the `thoughts` table. See [Expected Outcome](#expected-outcome) for the pack schema.

## Options

| Flag | Default | Meaning |
|---|---|---|
| `--window=<24h\|7d\|30d\|90d\|1y\|all>` | `24h` | Time window relative to now |
| `--after=YYYY/MM/DD` | — | Absolute start date (combines with `--before`; overrides `--window`) |
| `--before=YYYY/MM/DD` | — | Absolute end date |
| `--labels=LABEL1,LABEL2` | `SENT` | Comma-separated Gmail labels (case-insensitive; system labels like `STARRED` and user label IDs from `--list-labels` both work) |
| `--limit=N` | `50` | Max emails to process |
| `--dry-run` | off | Preview without writing anything |
| `--list-labels` | off | List all Gmail labels and exit |
| `--login-hint=EMAIL` | from env | Prefill the OAuth consent screen |
| `--engaged-only` | on | Only ingest threads where you've replied |
| `--include-unengaged` | off | Disable the engagement filter |
| `--refresh-engagement` | off | Force full-history re-sweep of engaged threads |
| `--override-labels=LABEL1,LABEL2` | `STARRED,IMPORTANT` | Labels that bypass the engagement filter |
| `--no-atomize` | off | Skip LLM atomization entirely |
| `--atomize-min-words=N` | `150` | Only atomize messages >= N words |
| `--atomize-provider=P` | `anthropic`, or `GMAIL_ATOMIZE_PROVIDER` | `anthropic` \| `openrouter` \| `claude-cli` — an unknown value, a missing key for the HTTP providers, `claude-cli` inside a Claude Code session, a `CLAUDE_CLI_ENV` that is not a list of names, or a `claude` CLI not signed in as it is run refuses the run at startup with exit 1 (unless `--no-atomize` or `--list-labels`) |
| `--skip-contacts-refresh` | off | Silence the "contacts cache missing/stale" warning |

## Sensitivity routing

Each pack record — a message's subject with its body, or with one atom of it — is tiered locally by the brain's own sensitivity patterns: [`scripts/lib/sensitivity.mjs`](./scripts/lib/sensitivity.mjs) imports `sensitivityOf` from [`db/sensitivity.ts`](../../db/sensitivity.ts), the rules the brain's backfill tiers a thought by, so a rule the core gains reaches the pack (SMD-4721). The repository's consistency check 58 holds the tagger to the core's verdict.

- **restricted** — the core's verdict, exactly: national ids, passports, bank and card numbers, passwords and PINs, provider keys and tokens (Anthropic, OpenAI, AWS, GitHub, Slack, Google and more), private keys, JWTs, keys in a URL, raw hex keys. `sensitiveReasons` holds the core's label for the first rule found.
- **personal** — the core's personal rules (medication, health measurements, diagnoses, financial detail), plus two of the recipe's own: an email address and a phone number, since the core does not mark contact details.
- **standard** — everything else.

The pack record carries `sensitivity: <tier>` and `sensitiveReasons: [...]`. **The pack does not enforce a routing policy on its own** — your ingest pipeline decides what to do with each tier. Common patterns:

- **Block restricted entirely.** Simplest, safest. The atom is discarded.
- **Two-store routing.** Restricted atoms go to a separate Supabase project (or an access-limited schema / local SQLite) that your agents cannot query by default. Standard and personal atoms flow into the main thoughts pool.
- **Tag-and-store.** Everything lands in one store but `sensitivity` is indexed so queries can filter.

> [!CAUTION]
> In Daemonic Brain the default deployment keeps every thought on your box (local models, the egress gate's `deny` default — `SETUP.md`, "What may leave the box"), but this recipe's atomizer sends every long email to Anthropic or OpenRouter (`--atomize-provider`), and the pack is embedded wherever your ingest pipeline runs — so "restricted stays local" is not automatic here; you have to wire it up. If you intend to treat restricted content as off-cloud, write the policy into your ingest pipeline before you run this recipe on a large mailbox.

The patterns are a denylist: they narrow what is tagged standard, they do not prove nothing sensitive is. To tune them, change the core's rules in `db/sensitivity.ts` (the brain's backfill, smart-ingest and the Chrome extension read them too), or the two contact rules in `sensitivity.mjs`. Some of the core's rules are slow on a long run without spaces (SMD-4704).

## Engagement filter

On the first real run the script does one Gmail search (`from:me`, paginated) to build a set of thread IDs where you've sent at least one message. That set is cached at `ENGAGED_THREADS_PATH` (default: `data/gmail-state/engaged-threads.json`) and refreshed incrementally (default: `newer_than:<days-stale>d`) on subsequent runs.

Why the filter exists: unengaged threads are almost always noise — marketing, auto-notifications, one-way senders. Mailbox providers treat replies as the #1 engagement signal, and this recipe leans on that prior. Override labels like `STARRED` and `IMPORTANT` bypass the filter so you don't lose inbound-only items you've manually flagged as important.

To disable: `--include-unengaged`.
To rebuild from scratch: `--refresh-engagement`.

## Relationship tier

Each atom is tagged with `context.relationship_tier ∈ {contact, known, unknown}`:

- **contact** — at least one From/To/Cc address appears in your contacts cache.
- **known** — the thread is engaged (you've replied) but no cache hit.
- **unknown** — neither engaged nor a contact.

This is **metadata, not a gate** — routing is still sensitivity-based. A downstream retrieval layer can use tiers for ranking ("prefer atoms from contacts") or filtering ("only show me Q4 commitments from known senders").

**Producing the contacts cache.** This recipe does not ship a contacts-export step because different deployments have different authoritative sources. The format you need is:

```json
{
  "generated_at": "2026-04-21T12:00:00Z",
  "unique_email_addresses": 342,
  "contacts": {
    "alice@example.com": { "name": "Alice Smith" },
    "bob@example.com":   { "name": "Bob Jones" }
  }
}
```

Three common sources:

1. **Companion CRM recipe.** If you run a CRM-style schema with person tiers (e.g. a future `schemas/crm-person-tiers/` contribution), write a small script that selects contacts from that table into the JSON above. See [Dependencies](#dependencies) below.
2. **Google Contacts API.** Use your existing OAuth client with the `contacts.readonly` scope and dump to JSON.
3. **vCard export.** Export your address book to vCard and convert with any off-the-shelf vcard→json tool.

Point the script at your file with:

```bash
export CONTACTS_CACHE_PATH="/path/to/contacts.json"
```

The recipe warns (not errors) when the cache is missing or older than 7 days, so you can start without it and add it later.

## Email correspondents as first-class entities

Every pack record includes a structured correspondents block:

```json
"gmail": {
  "correspondents": {
    "author":     [{ "name": "Alice Smith", "email": "alice@example.com" }],
    "recipients": [{ "name": null,          "email": "bob@example.com" }],
    "cc":         [{ "name": "Carol",       "email": "carol@example.com" }]
  }
}
```

The parsing happens once at pull time (RFC 2822–aware; handles quoted commas and display-name variants). A downstream job can walk these arrays and upsert each unique email as a row in `public.entities` keyed by `canonical_email`, then create `thought_entities` edges with `mention_role ∈ {author, recipient, cc}`.

The accompanying migration [`002_entities_canonical_email.sql`](./sql/002_entities_canonical_email.sql) adds the `canonical_email` column + indexes needed for that upsert path. It is idempotent and does not modify the core `thoughts` table.

Writing the upsert job itself is out of scope for this recipe — the shape of an `entities` table varies across Open Brain deployments. The pack gives you clean, pre-parsed inputs so the job is ~50 lines of Supabase-client code.

## Atomization

Long emails often bundle several distinct ideas (decisions, questions, commitments, context). Storing the whole message as one embedding-addressable thought hurts retrieval. The recipe's atomizer runs an LLM over any message >= `--atomize-min-words` (default 150) and splits it into a JSON array of atomic thoughts. Each atom becomes its own pack record with `memoryId = gmail:<id>#atom:<index>`. Short emails skip atomization and remain one record.

**Provider selection.** The default is `anthropic` (direct Messages API, `claude-sonnet-4-6`). OpenRouter works as a drop-in alternative (`anthropic/claude-sonnet-4.6`). The `claude-cli` provider is for a machine that has the Claude CLI signed in on its own and no API key to spare — opt-in, standalone terminal only. It pipes the prompt via **stdin** rather than the `-p` argument, so the email body never touches a command line, and it spawns the CLI as an argv array with **no shell**. `CLAUDE_CLI_PATH`, when set, must be a bare executable path — no `~`, no `$VAR`, no flags, since nothing expands them now. On Windows it must name the `claude.exe` that Anthropic's native installer provides (the npm install ships only a `.cmd` shim, which cannot be found or run without a shell) — see Troubleshooting.

`claude -p` is an agent, so the shared spawn shuts it in (SMD-5449): no tools, no MCP server, none of your settings files (their hooks, permission rules, `env`, `model` and CLAUDE.md; managed settings still apply), no file the mail names as `@path` read and sent to the model, no transcript or auto-memory, an empty temporary folder removed after, and an environment of its own without this recipe's keys, `ANTHROPIC_API_KEY` or any other variable the CLI reads from your shell ([atomizer's Setup, step 5](../atomizer/README.md#5-using---provider-claude-cli-optional), lists it). A Ctrl-C or SIGTERM stops it with the recipe. So sign the CLI in on its own, with `claude auth login`, or export the token `claude setup-token` makes as `CLAUDE_CODE_OAUTH_TOKEN` in the terminal you run the pull from (a long-lived secret: not in a shell profile). A CLI that signs in by `ANTHROPIC_API_KEY` or a gateway's or cloud provider's variables needs their names, not values, in `CLAUDE_CLI_ENV`, set in that shell. A `CLAUDE_CLI_ENV` that is not a list of names, or a CLI that is not signed in as it is run (`claude auth status` in its environment, no model call), stops the run at startup. The flags were measured on Claude Code 2.1.349; an older CLI that lacks one exits saying which, and to update it.

> [!WARNING]
> This recipe used to ship a fourth provider, `codex`, that ran `codex exec` over the email body, and one environment variable turned that run into a sandbox-bypass one. Email bodies are attacker-supplied text; an agent with tools, fed untrusted input, with its sandbox off, is a prompt-injection → local-code-execution primitive. Upstream deleted the identical branch from [`recipes/atomizer`](../atomizer/) for that reason and missed this copy; it is deleted here too (SMD-1251). The two HTTP providers above only generate text; `claude-cli` runs an agent, shut in as the paragraph above says.

**One atomizer, shared.** The atomizer is [`recipes/_shared/atomize-text.mjs`](../_shared/atomize-text.mjs), which [`recipes/atomizer`](../atomizer/) uses too; the Claude CLI spawn is [`claude-cli.mjs`](../_shared/claude-cli.mjs) beside it, and the From/To/Cc parsing is [`email-address.mjs`](../_shared/email-address.mjs). This recipe kept its own copies until SMD-4723, and they had drifted:
- **The email is fenced.** It goes to the model between `<INPUT>` and `</INPUT>`, any closing tag in it escaped (`</INPUT>` in any case, or with white space inside), and the prompt says everything inside the fence is data. This recipe's copy sent it bare, after a one-line label.
- **Errors carry no email text.** A failed call's error gives a provider's response body and the model's reply only as a length, unless `ATOMIZE_DEBUG=1`. The copy quoted both, cut at 160 characters by the caller.
- **This recipe passes its own defaults**, `anthropic` and the models above; the shared module's are `recipes/atomizer`'s. The OpenRouter model is now an id OpenRouter has: the copy sent `anthropic/claude-sonnet-4-6`, with a dash, so every OpenRouter call may have failed and fallen back to whole emails.

**Failure handling.** If atomization fails for a specific message (timeout, non-JSON response, API error), the message falls back to a single whole-message record and the run continues. You never lose data to an atomizer hiccup.

## Expected Outcome

After a successful run you should see:

- A pack file at `data/local-export/gmail/runs/<ISO-timestamp>.json`. Top-level shape:

  ```json
  {
    "version": 2,
    "source_type": "gmail_export",
    "run_id": "2026-04-21T12-00-00-000Z",
    "generated_at": "2026-04-21T12:00:00Z",
    "stats": {
      "messages_found": 47,
      "messages_processed": 23,
      "emails_atomized": 6,
      "atomize_failures": 0,
      "skip_reasons": { "no_engagement": 15, "auto_generated": 9, "too_short": 0 }
    },
    "safe_memories": [ /* atomic thought records */ ],
    "personal_memories": []
  }
  ```

- Each record in `safe_memories` has `memoryId`, `text`, `fingerprint` (SHA-256), `sensitivity`, `sensitiveReasons`, and a `context` block with source provenance, relationship tier, and structured correspondents.
- Append-only state logs grow: `data/gmail-state/fetched.jsonl` + `extracted.jsonl` + `errors.jsonl`.
- Re-running the same command produces **no duplicate fetches** (already-seen Gmail IDs are skipped) and the pack's `stats.already_fetched` reflects that.

## Dependencies

- **Content fingerprint dedup.** The pack's `fingerprint` field follows the convention documented in [recipes/content-fingerprint-dedup](../../recipes/content-fingerprint-dedup/). Your ingest pipeline should use this for idempotency.
- **Optional: CRM person tiers.** If you run a `schemas/crm-person-tiers/` style schema, the contacts cache can be generated from it. This recipe does not depend on that schema being present — it's a performance enhancement, not a requirement.
- **The shared modules.** [`recipes/_shared/`](../_shared/) holds the atomizer, the Claude CLI spawn, the address parser and the Gmail reader ([`gmail.mjs`](../_shared/gmail.mjs): the OAuth token and consent flow, the API calls with their retry, and the body cleanup; [`recipes/email-history-import`](../email-history-import/) uses it too, SMD-4730), so run the recipe from a checkout of this repository, as `scripts/lib/sensitivity.mjs` already requires. The spawn pipes multi-line prompts via stdin instead of the `-p` command-line flag (fixes silent truncation under a Windows shell) and runs the CLI without a shell. If you run a separate re-atomization batch job elsewhere, import the shared modules rather than copying them.

## Troubleshooting

**`No credentials` / `Missing Gmail OAuth credentials`**
Set `GMAIL_OAUTH_CLIENT_ID` and `GMAIL_OAUTH_CLIENT_SECRET` before running. See [Step 1](#1-create-the-gmail-oauth-client).

**`Port 3847 in use`**
Another process holds the OAuth callback port, at 127.0.0.1 or at `[::1]`. Kill that process, or set `GMAIL_CALLBACK_PORT=3848` (remember to register the new redirect URI in Google Cloud Console if you pick a different port).

**`Token refresh failed: invalid_grant`**
Refresh token expired or was revoked. Delete `scripts/pull-gmail/token.json` and re-run to trigger a fresh browser flow.

**Most emails are skipped**
Expected. The engagement filter, auto-generated noise filter, and 10-word minimum are aggressive by design. Run with `--include-unengaged` to see what's being filtered, or inspect `data/gmail-state/extracted.jsonl` for per-message skip reasons.

**Atomization always fails with `no JSON array found`**
Usually an LLM budget issue or prompt-mangling. With `--atomize-provider=anthropic`, check `ANTHROPIC_API_KEY` is set and has credit. With `--atomize-provider=claude-cli`, make sure you're running from a standalone terminal, not nested inside a Claude Code session. Set `--no-atomize` to confirm the rest of the pipeline works without the LLM hop.

**`Claude CLI spawn error: … ENOENT` (or `… EINVAL` on Windows)**
The CLI is spawned without a shell. `CLAUDE_CLI_PATH` must be a bare executable path — `~`, `$VAR` and trailing flags are not expanded — that exists and is executable (`EACCES` means a directory or a file without the exec bit). On Windows, `claude` in your terminal is usually the npm install's `.cmd` shim, which this spawn cannot find (`ENOENT`) or run (`EINVAL`); the npm install provides no `.exe`. Install Claude Code with Anthropic's native Windows installer (`irm https://claude.ai/install.ps1 | iex`), which provides `claude.exe`, and set `CLAUDE_CLI_PATH` to it — or use `--atomize-provider=anthropic`. The error message carries the same hint; when `CLAUDE_CLI_PATH` is not set at all it says instead that `claude` was not found on PATH.

**`the claude CLI is not signed in on its own`**
The `claude-cli` provider runs the CLI with none of your settings files or keys (Provider selection), and the pull checks at startup that it is signed in that way. Sign it in with `claude auth login`. A CLI that worked through `ANTHROPIC_API_KEY` or a gateway's variables needs `CLAUDE_CLI_ENV` naming them; one that worked through a settings file's `apiKeyHelper` needs `claude auth login`, or its key exported and named. `the claude CLI does not know …` means it is older than the flags the pull runs it with: `claude update`.

**`Claude CLI exited with code N` with no detail**
Most often the CLI is not signed in on its own: it runs with none of your settings files or keys (Provider selection), so a CLI that worked through `ANTHROPIC_API_KEY` or a gateway's variables now needs `CLAUDE_CLI_ENV` naming them, and one that worked through a settings file's `apiKeyHelper` needs `claude auth login`, or its key exported and named. `claude auth status` in your shell is no check, since it sees what the spawn does not. The CLI's stdout and stderr are withheld from the log by default because the CLI often echoes its prompt, which here is email text. Set `ATOMIZE_DEBUG=1` to include the first few hundred characters of each while debugging — a `Not logged in` failure shows up there. A CLI too old for the flags that shut it in says so without the switch, naming the flag. The same switch shows an HTTP provider's error body and the model's unparsable reply, which are otherwise given only as a length (`<N chars, set ATOMIZE_DEBUG=1 to see>`).

**`Cache stale but --skip-contacts-refresh — using old cache`**
The contacts cache file is older than 7 days. Regenerate it from whatever source you used in [Relationship tier](#relationship-tier), or accept the stale cache for this run.

**Want the ingest pipeline too**
The pack format is designed to flow into a fingerprint-dedup + sensitivity-gate + `upsert_thought` path. If you don't already have one, start with the simpler one-thought-per-email path in [`recipes/email-history-import/`](../email-history-import/) and layer the sensitivity + atomization logic from this recipe on top once that baseline works. The sensitivity tagger imports `db/sensitivity.ts`, so it travels with a checkout of this repository, not as a file of its own: call `sensitivityOf` from the core, under Bun.

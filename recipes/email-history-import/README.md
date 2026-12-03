# Email History Import

> **In Daemonic Brain (SMD-2126).** `pull-gmail.ts` reaches the brain as a PostgREST client — `${SUPABASE_URL}/rest/v1/…` with a service-role key — and embeds each item itself; Daemonic Brain's stack runs no PostgREST (SETUP.md), so the import fails at its first request (`--dry-run` runs). It becomes an adapter of the ingestion contract — the parser emits items for `bun db/ingest-records.ts --source items --items`, which inserts each row itself with 003's fingerprint function, the audit actor and its `thought_sources` identity (`bun db/reembed.ts` embeds it) — in SMD-2021 (after SMD-2136); the decision for the class is in `docs/vendored-disposition.md`.

> Import your Gmail email history into Daemonic Brain as searchable, embedded thoughts.

Your email is full of decisions, commitments, and context that your AI has never seen. This recipe connects to Gmail, pulls the emails that matter (filtering out receipts, auto-replies, and noise), and loads them into your brain. Once imported, your AI can recall what you said to someone three months ago, find that pricing discussion from last quarter, or surface commitments you forgot about.

## What It Does

Pulls your Gmail history via the Gmail API and loads each email into Open Brain as a single thought. The script generates embeddings and extracts metadata (topics, people, action items) locally via OpenRouter, then inserts directly into Supabase with SHA-256 content fingerprint dedup.

**One email = one thought.** No chunking, no parent/child relationships. This aligns with how the OB1 community handles long content (truncate for embedding, store full content).

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- [Bun](https://bun.sh) 1.2+ installed
- Google Cloud project with Gmail API enabled
- Gmail API OAuth credentials (Client ID + Client Secret)
- OpenRouter API key (same one from your Open Brain setup)

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
EMAIL HISTORY IMPORT -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR OPEN BRAIN SETUP
  Supabase Project URL:  ____________
  Supabase Service Key:  ____________
  OpenRouter API Key:    ____________

GENERATED DURING SETUP
  Google Cloud Project ID:     ____________
  Gmail OAuth Client ID:       ____________.apps.googleusercontent.com
  Gmail OAuth Client Secret:   ____________

--------------------------------------
```

## Setup

1. **Enable Gmail API** in your Google Cloud project
2. **Create OAuth 2.0 credentials** (Desktop app type) and download as `credentials.json` into this folder
3. **Set environment variables:**

   ```bash
   export SUPABASE_URL=https://YOUR_REF.supabase.co
   export SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
   export OPENROUTER_API_KEY=sk-or-v1-your-key
   ```

4. **First run — authenticate:**

   ```bash
   bun pull-gmail.ts --dry-run --limit=5
   ```

   This opens a browser window for OAuth consent, and prints its URL in case it doesn't. The consent callback listens at port 3847 on the loopback addresses alone (127.0.0.1, and `[::1]` where the machine has it), and only Google's redirect, carrying back the random `state` the consent URL sent, ends its wait (SMD-3406). After authorizing, your token is cached in `token.json`, readable by your user alone.

The Gmail side (the token and its refresh, the consent flow, the API calls and the body cleanup) is [`recipes/_shared/gmail.mjs`](../_shared/gmail.mjs), which [`recipes/gmail-smart-pull`](../gmail-smart-pull/) uses too (SMD-4730), so run the script from a checkout of this repository. `credentials.json` may hold the client as Google Cloud Console's Desktop-app download writes it (under `installed`) or at its top level.

## Usage

```bash
# Dry run — see what would be imported
bun pull-gmail.ts --dry-run

# Import sent emails from the last 90 days
bun pull-gmail.ts --window=90d --limit=500

# Import starred emails
bun pull-gmail.ts --labels=STARRED

# List all Gmail labels
bun pull-gmail.ts --list-labels
```

### Options

| Flag | Default | Description |
|------|---------|-------------|
| `--window=` | `24h` | Time window: `24h`, `7d`, `30d`, `90d`, `1y`, `all` |
| `--labels=` | `SENT` | Comma-separated Gmail labels |
| `--limit=` | `50` | Max emails to process |
| `--dry-run` | off | Preview without ingesting |
| `--list-labels` | off | List all Gmail labels and exit |
| `--ingest-endpoint` | off | Use `INGEST_URL`/`INGEST_KEY` instead of Supabase direct insert |

### Ingestion modes

**Default (Supabase direct insert)** — The script generates embeddings and extracts metadata via OpenRouter, then inserts directly into Supabase with content fingerprint dedup. Requires `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `OPENROUTER_API_KEY`. This matches the pattern used by the ChatGPT import and MCP server.

**`--ingest-endpoint`** — POSTs `{ content, source, content_fingerprint, extra_metadata }` with an `x-ingest-key` header to a capture endpoint of your own that embeds and stores server-side. Requires `INGEST_URL` and `INGEST_KEY`. Nothing in this repository serves that shape today; use it if you run one.

## How It Works

1. **Fetch** emails from Gmail API by label and time window, retrying a rate limit or a server error with backoff (or as long as `Retry-After` asks, up to a minute)
2. **Extract** body (base64 decode, HTML-to-text, strip quoted replies and signatures)
3. **Filter** out noise (no-reply senders, receipts, auto-generated, <10 words)
4. **Deduplicate** via sync-log (tracks Gmail message IDs already imported)
5. **Embed** content via OpenRouter (`text-embedding-3-small`)
6. **Classify** via LLM (topics, type, people, action items)
7. **Upsert** into Supabase with SHA-256 [content fingerprint](../../recipes/content-fingerprint-dedup/README.md) — re-running produces zero duplicates

### What gets filtered out

- Auto-generated emails (receipts, confirmations, password resets)
- No-reply / notification senders
- Emails with <10 words after cleanup
- Quoted replies and email signatures are stripped before ingestion

## Expected Outcome

Each imported email becomes one row in the `thoughts` table:
- `content`: Email body with context prefix (`[Email from X | Subject: Y | Date: Z]`)
- `embedding`: 1536-dim vector for semantic search (truncated to 8K chars)
- `metadata`: LLM-extracted topics, type, people, action items, plus `source: "gmail"`, `gmail_id`, `gmail_labels`, `gmail_thread_id`
- `content_fingerprint`: Normalized SHA-256 hash for dedup (see [content fingerprint primitive](../../recipes/content-fingerprint-dedup/README.md))

## Troubleshooting

**OAuth flow fails:** Make sure your redirect URI in Google Cloud Console is `http://localhost:3847/callback`.

**No thoughts appear:** Check that `SUPABASE_SERVICE_ROLE_KEY` is your service role key (not the anon key). RLS blocks anon inserts.

**Re-running imports the same emails:** The `sync-log.json` file tracks imported Gmail IDs. Delete it to re-import everything. Content fingerprints provide a second layer of dedup at the database level.

**Embedding/metadata errors:** Verify your `OPENROUTER_API_KEY` has credits. The script calls OpenRouter for both embedding generation and metadata extraction.

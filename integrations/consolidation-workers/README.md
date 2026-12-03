# Consolidation Workers

![Community Contribution](https://img.shields.io/badge/OB1_COMMUNITY-Approved_Contribution-2ea44f?style=for-the-badge&logo=github)

**Created by [@alanshurafa](https://github.com/alanshurafa)**

> A metadata normalization worker for post-import thought quality improvement via LLM reclassification.
>
> **The bio worker is `db/bio-profile.ts` since SMD-3319**, a stopgap port onto the brain's own scripts ([db/README.md](../../db/README.md), "The bio profile"). This integration holds the metadata worker alone, until its own port (SMD-3319's next PR).

## What It Does

This integration provides one worker, run under Bun against your Postgres, that improves thought quality after initial import:

**Metadata Normalization Worker** (`metadata-norm/index.ts`): Finds thoughts with weak metadata (catch-all type="reference", default importance=3, low-confidence topics) and re-evaluates them via LLM. Only applies changes when the reclassification confidence exceeds 0.8 and the change is material (different type, importance shift >= 2, or new topics where none existed). Marks reviewed thoughts to prevent re-processing.

The worker:
- Use three-tier LLM fallback: OpenRouter (primary) > OpenAI > Anthropic
- Support dry-run mode for previewing changes without writing
- Log all operations to the `consolidation_log` table for auditability
- Authenticate through `_shared/auth.ts` (the core server's module): named, scoped, SHA-256-hashed keys in `MCP_ACCESS_KEYS`, fail-closed when none is configured; a `read` key may only dry-run
- Use wildcard CORS for flexible deployment

For the full tool and worker inventory, see `docs/05-tool-audit.md` in the repository root.

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- **Enhanced thoughts schema** applied — install `schemas/enhanced-thoughts` for the `type`, `importance`, `sensitivity_tier`, and `source_type` columns
- **Entity-extraction schema** applied — install `schemas/entity-extraction` for the `consolidation_log` table
- At least one LLM API key: OpenRouter (recommended), OpenAI, or Anthropic
- [Bun](https://bun.sh) installed, and a checkout of this repository (the workers run from it)

## Steps

1. Check out this repository — the workers run from it, under Bun.
2. Start `metadata-norm/index.ts` with the environment below.
3. Set the required environment variables and API keys.
4. Run each worker in dry-run mode first, then apply changes.
5. Verify the resulting rows in `consolidation_log` and `thoughts`.

### 1. Check Out the Integration

The workers run from a checkout of this repository: each imports the repository's SQL shim by relative path, and the access-key module from `../_shared/auth.ts` beside it (the core server's, held byte-identical by `integrations/test-auth.ts`). Nothing is copied anywhere and nothing is deployed but the two processes (SMD-1800; [Run a Vendored Server](../../primitives/deploy-remote-mcp/) walks the same steps).

### 2. Run the Workers

> **Runs under Bun.** The worker imports the repository's SQL shim (`compat/supabase-sql`, which imports `bun`) and is Bun-native — `process.env` for its environment, a default-exported `{ port, fetch }` that `bun` serves (FORK.md change 74 moved `consolidation-bio`; SMD-1798 moved `consolidation-metadata`, whose two-group `.or()` over the candidates the shim did not read until then; SMD-1799 gave both the shape) — one HTTP process each, as every server here is; from a checkout of this repository each serves on `PORT` (8000 unset — podman's `gvproxy` holds that port on macOS, so set one):
>
> ```bash
> PORT=8788 SUPABASE_URL='postgres://user:password@host:5432/openbrain' MCP_ACCESS_KEYS='cron:write:<sha256-of-your-key>' OPENROUTER_API_KEY='…' bun integrations/consolidation-workers/metadata-norm/index.ts
> ```
>
> `SUPABASE_URL` carries the Postgres connection string (the shim's convention; `SUPABASE_SERVICE_ROLE_KEY` may be left unset), and the other variables are the secrets the steps below set, passed as environment — see [Run a migrated server under Bun](../../compat/supabase-sql/README.md#3-run-a-migrated-server-under-bun). Where the scheduler runs on the same machine, add `OB1_LISTEN_HOST=127.0.0.1`, so each worker listens on the loopback alone. `integrations/test-auth.ts` starts both this way in CI, and `integrations/test-writes.ts` drives the bio worker's two write paths and the metadata worker's review against Postgres.

### 3. Set Environment Variables

```bash
export \
  MCP_ACCESS_KEYS="cron:write:<sha256-of-your-key>" \
  OPENROUTER_API_KEY="your-openrouter-key"
```

`MCP_ACCESS_KEYS` holds one `name:scope:sha256` entry per caller — the hash, never the key; mint one as [Run a Vendored Server, Step 3](../../primitives/deploy-remote-mcp/README.md#step-3-mint-an-access-key) shows. The older single `MCP_ACCESS_KEY` still works, compared by digest. One `MCP_ACCESS_KEYS` list serves every server you run — set the whole list, comma-separated, in each worker's environment. Both workers write, so a real run needs a `write` key; a `read` key may only `dry_run=true`.

Optional multi-provider fallback:

```bash
export \
  OPENAI_API_KEY="your-openai-key" \
  ANTHROPIC_API_KEY="your-anthropic-key"
```

Optional tuning:

```bash
export \
  CONSOLIDATION_MAX_CALLS="100" \
  FETCH_TIMEOUT_MS="60000"
```

- `CONSOLIDATION_MAX_CALLS` — cap on LLM completions per metadata-norm
  invocation. Defaults to 100; set to `0` to disable the cap. When the
  cap trips, the response includes `truncated: { reason, cap }` and
  already-written `consolidation_reviewed` markers are preserved.
- `FETCH_TIMEOUT_MS` — per-provider LLM fetch timeout in milliseconds.
  Defaults to 60000. On timeout the fallback chain advances to the
  next configured provider.

### 4. Run the Metadata Normalization Worker

Preview what would change (dry run):

```bash
curl -X POST "http://localhost:8788/?dry_run=true&limit=20" \
  -H "x-brain-key: your-access-key"
```

Apply changes:

```bash
curl -X POST "http://localhost:8788/?limit=20" \
  -H "x-brain-key: your-access-key"
```

Increase batch size (max 100):

```bash
curl -X POST "http://localhost:8788/?limit=100" \
  -H "x-brain-key: your-access-key"
```

### 5. Verify the Results

Check the consolidation log for operations:

```sql
SELECT operation, survivor_id, details, created_at
FROM consolidation_log
ORDER BY created_at DESC
LIMIT 10;
```

Check metadata normalization results:

```sql
SELECT id, type, importance, metadata->>'consolidation_reason' AS reason
FROM thoughts
WHERE metadata->>'consolidation_reviewed' = 'true'
ORDER BY updated_at DESC
LIMIT 10;
```

## Expected Outcome

After running the workers:

- **Metadata normalization**: Thoughts previously stuck with generic type="reference" or default importance=3 are reclassified with higher confidence. Each change is logged with the reason and model used. Thoughts that were reviewed but not changed are marked `consolidation_reviewed: true` to avoid re-processing.

## Troubleshooting

**Issue: Metadata worker finds 0 candidates**
Solution: Candidates must have `type = 'reference'` with confidence < 0.7, or `importance = 3` with confidence < 0.7, and must not already be marked `consolidation_reviewed`. Check your thoughts meet these criteria.

**Issue: All LLM providers fail**
Solution: Verify your API keys are set correctly. Check the worker's stderr for the specific error. The worker tries OpenRouter first, then OpenAI, then Anthropic.

**Issue: consolidation_log insert fails**
Solution: Ensure the entity-extraction schema is applied. The `consolidation_log` table is created by `schemas/entity-extraction`. This is a non-fatal error — the thought updates still succeed.

## Architecture

```
consolidation-workers/
  _shared/           # Shared config and helpers (as in upstream's enhanced-mcp)
    auth.ts          # Access keys — a copy of server-portable/auth.ts
    config.ts        # Constants, models, prompt, patterns
    helpers.ts       # Type coercion, embedding, metadata extraction
  metadata-norm/
    index.ts         # Metadata quality improvement worker
  metadata.json      # Daemonic Brain contribution metadata
  README.md          # This file
```

This is an optional enhancement — it is not required for a working brain. Install it after the enhanced-thoughts and entity-extraction schemas if you want automated thought quality improvement.
